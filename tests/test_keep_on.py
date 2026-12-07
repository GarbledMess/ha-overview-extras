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


async def test_setup_candidates_for_admins(hass, hass_ws_client, office) -> None:
    # These automations have no id (hand-written YAML the editor can't save), so they're left alone.
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "overview_extras/keep_on_rooms"})
    msg = await client.receive_json()
    assert msg["result"]["setup"] == {}


async def test_helpers_added_like_the_browser_does(hass: HomeAssistant, hass_ws_client, hass_client) -> None:
    """What an admin's browser does on load: create input_booleans, add them through the automation editor's API."""
    bp = Path(hass.config.path("blueprints/automation", PATH))
    bp.parent.mkdir(parents=True, exist_ok=True)
    bp.write_text(BLUEPRINT)
    Path(hass.config.path("configuration.yaml")).write_text("automation: !include automations.yaml\n")
    Path(hass.config.path("automations.yaml")).write_text(
        "- id: '1700000000001'\n"
        "  alias: Study - lights\n"
        "  use_blueprint:\n"
        f"    path: {PATH}\n"
        "    input:\n"
        "      light_entities:\n"
        "      - light.study_lights\n"
    )
    area_reg = ar.async_get(hass)
    ent_reg = er.async_get(hass)
    study = area_reg.async_create("Study")
    light = ent_reg.async_get_or_create("light", "test", "study_lights", suggested_object_id="study_lights")
    ent_reg.async_update_entity(light.entity_id, area_id=study.id)
    hass.states.async_set(light.entity_id, "off")

    for domain in ("frontend", "http", "config", "input_boolean"):
        assert await async_setup_component(hass, domain, {})
    from homeassistant import config as conf_util

    assert await async_setup_component(hass, "automation", await conf_util.async_hass_config_yaml(hass))
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    await hass.config_entries.flow.async_configure(result["flow_id"], {})
    await hass.async_block_till_done()

    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "overview_extras/keep_on_rooms"})
    found = (await client.receive_json())["result"]
    assert found["rooms"] == {}
    [auto] = found["setup"][study.id]
    assert auto["id"] == "1700000000001" and auto["force_on"] is False and auto["force_off"] is False

    # One browser at a time.
    await client.send_json_auto_id({"type": "overview_extras/keep_on_claim", "automation_id": "1700000000001"})
    assert (await client.receive_json())["result"] == {"ok": True}
    await client.send_json_auto_id({"type": "overview_extras/keep_on_claim", "automation_id": "1700000000001"})
    assert (await client.receive_json())["result"] == {"ok": False}

    # What the browser sends.
    ids = {}
    for kind in ("on", "off"):
        await client.send_json_auto_id({"type": "input_boolean/create", "name": f"Study Light Force {kind.title()}", "icon": "mdi:lightbulb-on"})
        msg = await client.receive_json()
        assert msg["success"], msg
        ids[kind] = f"input_boolean.{msg['result']['id']}"
    await hass.async_block_till_done()
    # Underscores in the ids, spaces in the names.
    assert ids == {"on": "input_boolean.study_light_force_on", "off": "input_boolean.study_light_force_off"}
    assert hass.states.get(ids["on"]).attributes["friendly_name"] == "Study Light Force On"
    http = await hass_client()
    cfg = await (await http.get("/api/config/automation/config/1700000000001")).json()
    cfg["use_blueprint"]["input"]["force_on_entities"] = [ids["on"]]
    cfg["use_blueprint"]["input"]["force_off_entities"] = [ids["off"]]
    resp = await http.post("/api/config/automation/config/1700000000001", json=cfg)
    assert resp.status == 200, await resp.text()
    await hass.async_block_till_done()

    await client.send_json_auto_id({"type": "overview_extras/keep_on_rooms"})
    found = (await client.receive_json())["result"]
    assert found["rooms"] == {study.id: {"entities": [ids["on"]], "ends": None}}
    assert found["setup"] == {}
    await _keep(hass, study.id, 15)
    assert hass.states.get(ids["on"]).state == "on"


async def test_an_automation_with_only_force_on_still_gets_force_off(hass: HomeAssistant, hass_ws_client) -> None:
    bp = Path(hass.config.path("blueprints/automation", PATH))
    bp.parent.mkdir(parents=True, exist_ok=True)
    bp.write_text(BLUEPRINT)
    study = ar.async_get(hass).async_create("Study")
    ent_reg = er.async_get(hass)
    light = ent_reg.async_get_or_create("light", "test", "study_lights", suggested_object_id="study_lights")
    ent_reg.async_update_entity(light.entity_id, area_id=study.id)
    hass.states.async_set(light.entity_id, "off")
    assert await async_setup_component(hass, "frontend", {})
    assert await async_setup_component(hass, "input_boolean", {"input_boolean": {"study_light_force_on": {}}})
    assert await async_setup_component(
        hass,
        "automation",
        {"automation": [{"id": "42", "alias": "Study - lights", "use_blueprint": {"path": PATH, "input": {
            "light_entities": ["light.study_lights"], "force_on_entities": ["input_boolean.study_light_force_on"]}}}]},
    )
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    await hass.config_entries.flow.async_configure(result["flow_id"], {})
    await hass.async_block_till_done()
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "overview_extras/keep_on_rooms"})
    found = (await client.receive_json())["result"]
    assert study.id in found["rooms"]  # usable already
    assert [(a["id"], a["force_on"], a["force_off"]) for a in found["setup"][study.id]] == [("42", True, False)]
