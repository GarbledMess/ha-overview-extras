"""Keep lights on: times a room's Unified light force-on helpers."""

from datetime import timedelta
from pathlib import Path

import pytest

from homeassistant import config_entries
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import area_registry as ar, entity_registry as er
from homeassistant.setup import async_setup_component
from homeassistant.util import dt as dt_util
from pytest_homeassistant_custom_component.common import async_fire_time_changed

from custom_components.overview_extras.const import DOMAIN

# A stand-in with the real blueprint's file name and the inputs we read. Like the real one, it
# triggers on its force-on entities.
BLUEPRINT = """
blueprint:
  name: Unified light (test stand-in)
  domain: automation
  input:
    light_entities:
      selector: {entity: {domain: [light, switch], multiple: true}}
    force_on_entities:
      default: []
      selector: {entity: {domain: [input_boolean, switch], multiple: true}}
triggers:
  - trigger: state
    entity_id: !input force_on_entities
actions: []
"""
PATH = "UnifiedLightControl/unified_presence_day_night_light_control.yaml"


async def _tick(hass, minutes):
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(minutes=minutes))
    await hass.async_block_till_done()


@pytest.fixture
async def office(hass: HomeAssistant, hass_storage, request):
    # A hold saved before a restart: @pytest.mark.hold(minutes from now; negative = already over).
    if (mark := request.node.get_closest_marker("hold")) is not None:
        ends = dt_util.utcnow() + timedelta(minutes=mark.args[0])
        hass_storage[f"{DOMAIN}.keep_on"] = {
            "version": 1,
            "key": f"{DOMAIN}.keep_on",
            "data": {"holds": {"office": {"ends": ends.isoformat(), "entities": [FORCE_ON]}}},
        }
    bp = Path(hass.config.path("blueprints/automation", PATH))
    bp.parent.mkdir(parents=True, exist_ok=True)
    bp.write_text(BLUEPRINT)

    area_reg = ar.async_get(hass)
    ent_reg = er.async_get(hass)
    office = area_reg.async_create("Office")
    hall = area_reg.async_create("Hall")
    for area, object_id in ((office, "office_lights"), (hall, "hall_lights")):
        light = ent_reg.async_get_or_create("light", "test", object_id, suggested_object_id=object_id)
        ent_reg.async_update_entity(light.entity_id, area_id=area.id)
        hass.states.async_set(light.entity_id, "off")

    assert await async_setup_component(hass, "frontend", {})
    assert await async_setup_component(
        hass, "input_boolean", {"input_boolean": {"office_light_force_on": {"initial": request.node.get_closest_marker("hold") is not None}, "office_light_force_off": {}}}
    )
    assert await async_setup_component(
        hass,
        "automation",
        {
            "automation": [
                {
                    "alias": "Office - lights",
                    "use_blueprint": {
                        "path": PATH,
                        "input": {
                            "light_entities": ["light.office_lights"],
                            "force_on_entities": ["input_boolean.office_light_force_on"],
                        },
                    },
                },
                # The hall's automation has no force-on helper: nothing to hold its lights with.
                {"alias": "Hall - lights", "use_blueprint": {"path": PATH, "input": {"light_entities": ["light.hall_lights"]}}},
            ]
        },
    )
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    await hass.config_entries.flow.async_configure(result["flow_id"], {})
    await hass.async_block_till_done()
    return office.id


FORCE_ON = "input_boolean.office_light_force_on"


async def _rooms(hass, hass_ws_client):
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "overview_extras/keep_on_rooms"})
    msg = await client.receive_json()
    assert msg["success"], msg
    return msg["result"]["rooms"]


async def _keep(hass, area_id, minutes):
    await hass.services.async_call(DOMAIN, "keep_lights_on", {"area_id": area_id, "minutes": minutes}, blocking=True)
    await hass.async_block_till_done()


async def test_rooms_come_from_the_blueprint_automations(hass, hass_ws_client, office) -> None:
    rooms = await _rooms(hass, hass_ws_client)
    assert rooms == {office: {"entities": [FORCE_ON], "ends": None}}


async def test_hold_turns_the_helper_on_then_off(hass, hass_ws_client, office) -> None:
    await _keep(hass, office, 30)
    assert hass.states.get(FORCE_ON).state == "on"
    assert (await _rooms(hass, hass_ws_client))[office]["ends"] is not None
    await _tick(hass, 29)
    assert hass.states.get(FORCE_ON).state == "on"
    await _tick(hass, 31)
    assert hass.states.get(FORCE_ON).state == "off"
    assert (await _rooms(hass, hass_ws_client))[office]["ends"] is None


async def test_pressing_again_replaces_the_time(hass, office) -> None:
    await _keep(hass, office, 30)
    await _keep(hass, office, 120)
    await _tick(hass, 60)
    assert hass.states.get(FORCE_ON).state == "on"
    await _tick(hass, 121)
    assert hass.states.get(FORCE_ON).state == "off"


async def test_zero_stops_it_even_without_a_timed_hold(hass, office) -> None:
    await _keep(hass, office, 30)
    await _keep(hass, office, 0)
    assert hass.states.get(FORCE_ON).state == "off"
    # Forced on some other way (a tag, the dashboard): Stop still lifts it.
    await hass.services.async_call("input_boolean", "turn_on", {"entity_id": FORCE_ON}, blocking=True)
    await _keep(hass, office, 0)
    assert hass.states.get(FORCE_ON).state == "off"


async def test_lifted_elsewhere_forgets_the_hold(hass, hass_ws_client, office) -> None:
    await _keep(hass, office, 30)
    # A Neutral tag, a person or the midnight reset turns the helper off...
    await hass.services.async_call("input_boolean", "turn_off", {"entity_id": FORCE_ON}, blocking=True)
    await hass.async_block_till_done()
    assert (await _rooms(hass, hass_ws_client))[office]["ends"] is None
    # ...and a later force-on by a tag isn't cut short when the old time would have run out.
    await hass.services.async_call("input_boolean", "turn_on", {"entity_id": FORCE_ON}, blocking=True)
    await _tick(hass, 31)
    assert hass.states.get(FORCE_ON).state == "on"


async def test_room_without_a_force_on_helper(hass, office) -> None:
    hall = ar.async_get(hass).async_get_area_by_name("Hall").id
    with pytest.raises(ServiceValidationError):
        await _keep(hass, hall, 30)


@pytest.mark.hold(-5)
async def test_a_hold_that_ended_during_a_restart_ends_at_start(hass, office) -> None:
    await hass.async_block_till_done()
    assert hass.states.get(FORCE_ON).state == "off"


@pytest.mark.hold(20)
async def test_a_hold_carries_on_across_a_restart(hass, office) -> None:
    await hass.async_block_till_done()
    assert hass.states.get(FORCE_ON).state == "on"
    await _tick(hass, 21)
    assert hass.states.get(FORCE_ON).state == "off"



def _study_automations(hass, inputs: str = "") -> Path:
    bp = Path(hass.config.path("blueprints/automation", PATH))
    bp.parent.mkdir(parents=True, exist_ok=True)
    bp.write_text(BLUEPRINT)
    Path(hass.config.path("configuration.yaml")).write_text("automation: !include automations.yaml\n")
    automations = Path(hass.config.path("automations.yaml"))
    automations.write_text(
        "- id: '1700000000001'\n"
        "  alias: Study - lights\n"
        "  description: ''\n"
        "  use_blueprint:\n"
        f"    path: {PATH}\n"
        "    input:\n"
        "      light_entities:\n"
        "      - light.study_lights\n" + inputs
    )
    return automations


async def _start(hass, area_name="living study"):
    area = ar.async_get(hass).async_create(area_name)
    ent_reg = er.async_get(hass)
    light = ent_reg.async_get_or_create("light", "test", "study_lights", suggested_object_id="study_lights")
    ent_reg.async_update_entity(light.entity_id, area_id=area.id)
    hass.states.async_set(light.entity_id, "off")
    assert await async_setup_component(hass, "frontend", {})
    from homeassistant import config as conf_util

    assert await async_setup_component(hass, "automation", await conf_util.async_hass_config_yaml(hass))
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    await hass.config_entries.flow.async_configure(result["flow_id"], {})
    await hass.async_block_till_done()
    await _tick(hass, 1)  # the debounced sync
    return area


ON, OFF = "input_boolean.living_study_light_force_on", "input_boolean.living_study_light_force_off"


async def _setup_list(client):
    await client.send_json_auto_id({"type": "overview_extras/keep_on_rooms"})
    return (await client.receive_json())["result"]


async def _browser(hass, client, http, area_id, auto):
    """What an admin's browser does on load (the frontend's keepOn.autoSetup)."""
    await client.send_json_auto_id({"type": "overview_extras/keep_on_claim", "automation_id": auto["id"]})
    assert (await client.receive_json())["result"] == {"ok": True}
    made = {}
    for kind in ("on", "off"):
        if auto[f"force_{kind}"]:
            continue
        await client.send_json_auto_id({"type": "input_boolean/create", "name": f"Living Study Light Force {kind.title()}"})
        msg = await client.receive_json()
        assert msg["success"], msg
        made[kind] = f"input_boolean.{msg['result']['id']}"
        await hass.async_block_till_done()
        await client.send_json_auto_id({"type": "config/entity_registry/update", "entity_id": made[kind], "area_id": area_id})
        assert (await client.receive_json())["success"]
    path = f"/api/config/automation/config/{auto['id']}"
    cfg = await (await http.get(path)).json()
    inputs = cfg["use_blueprint"]["input"]
    for kind, key in (("on", "force_on_entities"), ("off", "force_off_entities")):
        ids = [e for e in inputs.get(key, []) if e not in auto["replace"]]
        if kind in made:
            ids.append(made[kind])
        inputs[key] = ids
    resp = await http.post(path, json=cfg)
    assert resp.status == 200, await resp.text()
    await hass.async_block_till_done()
    await _tick(hass, 1)
    return made


async def test_helpers_for_an_automation_without_force_entities(hass: HomeAssistant, hass_ws_client, hass_client) -> None:
    automations = _study_automations(hass)
    assert await async_setup_component(hass, "input_boolean", {})
    assert await async_setup_component(hass, "config", {})
    study = await _start(hass)
    client = await hass_ws_client(hass)
    found = await _setup_list(client)
    assert found["rooms"] == {}
    [auto] = found["setup"][study.id]
    assert (auto["force_on"], auto["force_off"], auto["replace"]) == (False, False, [])
    # Nothing of ours is created any more.
    assert not [e for e in hass.states.async_entity_ids("switch") if "force" in e]

    made = await _browser(hass, client, await hass_client(), study.id, auto)
    assert made == {"on": ON, "off": OFF}
    ent_reg = er.async_get(hass)
    assert hass.states.get(ON).attributes["friendly_name"] == "Living Study Light Force On"
    assert ent_reg.async_get(ON).area_id == study.id
    assert ON in automations.read_text() and OFF in automations.read_text()
    found = await _setup_list(client)
    assert found == {"rooms": {study.id: {"entities": [ON], "ends": None}}, "setup": {}}
    await _keep(hass, study.id, 15)
    assert hass.states.get(ON).state == "on"
    await _keep(hass, study.id, 0)


async def test_old_switches_are_swapped_for_helpers_then_removed(hass: HomeAssistant, hass_ws_client, hass_client, hass_storage) -> None:
    """A room 0.8.1 gave our switches: the helpers replace them, and the switches go."""
    old_on, old_off = "switch.living_study_light_force_on", "switch.living_study_light_force_off"
    automations = _study_automations(
        hass, f"      force_on_entities:\n      - {old_on}\n      force_off_entities:\n      - {old_off}\n"
    )
    area = ar.async_get(hass).async_create("living study")
    hass_storage[f"{DOMAIN}.force_entities"] = {"version": 1, "key": f"{DOMAIN}.force_entities", "data": {"rooms": {area.id: ["off", "on"]}}}
    assert await async_setup_component(hass, "input_boolean", {})
    assert await async_setup_component(hass, "config", {})
    ent_reg = er.async_get(hass)
    light = ent_reg.async_get_or_create("light", "test", "study_lights", suggested_object_id="study_lights")
    ent_reg.async_update_entity(light.entity_id, area_id=area.id)
    hass.states.async_set(light.entity_id, "off")
    assert await async_setup_component(hass, "frontend", {})
    from homeassistant import config as conf_util

    assert await async_setup_component(hass, "automation", await conf_util.async_hass_config_yaml(hass))
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    await hass.config_entries.flow.async_configure(result["flow_id"], {})
    await hass.async_block_till_done()
    await _tick(hass, 1)
    # Still served while the automation uses them.
    assert hass.states.get(old_on) is not None

    client = await hass_ws_client(hass)
    [auto] = (await _setup_list(client))["setup"][area.id]
    assert (auto["force_on"], auto["force_off"], sorted(auto["replace"])) == (False, False, [old_off, old_on])
    await _browser(hass, client, await hass_client(), area.id, auto)
    await _tick(hass, 1)
    text = automations.read_text()
    assert ON in text and OFF in text and old_on not in text and old_off not in text
    assert ent_reg.async_get(old_on) is None and ent_reg.async_get(old_off) is None
    assert (await _setup_list(client))["setup"] == {}


async def test_only_the_missing_kind_is_needed(hass: HomeAssistant, hass_ws_client) -> None:
    _study_automations(hass, "      force_on_entities:\n      - input_boolean.study_force_on\n")
    assert await async_setup_component(hass, "input_boolean", {"input_boolean": {"study_force_on": {}}})
    study = await _start(hass)
    client = await hass_ws_client(hass)
    [auto] = (await _setup_list(client))["setup"][study.id]
    assert (auto["force_on"], auto["force_off"]) == (True, False)
def test_blueprint_inputs_from_either_ha_version() -> None:
    from custom_components.overview_extras.keep_on import blueprint_config

    use = {"path": PATH, "input": {"light_entities": ["light.a"]}}

    class New:  # Home Assistant 2026.12 and later
        raw_blueprint_inputs = {"use_blueprint": use}
        raw_config = {"triggers": []}

    class Old:  # before 2026.12
        _blueprint_inputs = {"use_blueprint": use}
        raw_config = {"triggers": []}

    class Plain:
        raw_config = {"triggers": []}

    assert blueprint_config(New()) == use
    assert blueprint_config(Old()) == use
    assert blueprint_config(Plain()) == {}
