"""Room page order (Rearrange dialog) and entities tied to floors."""

from homeassistant import config_entries
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.helpers import area_registry as ar, floor_registry as fr
from homeassistant.setup import async_setup_component

from custom_components.overview_extras.const import DOMAIN, LAYOUT_STORAGE_KEY


async def _setup(hass: HomeAssistant):
    assert await async_setup_component(hass, "frontend", {})
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    await hass.config_entries.flow.async_configure(result["flow_id"], {})
    await hass.async_block_till_done()
    return hass.config_entries.async_entries(DOMAIN)[0]


async def test_room_layout_saved_and_reset(hass: HomeAssistant, hass_ws_client, hass_storage) -> None:
    await _setup(hass)
    ar.async_get(hass).async_create("Kitchen")
    client = await hass_ws_client(hass)

    await client.send_json_auto_id({"type": "overview_extras/arrangement"})
    msg = await client.receive_json()
    assert msg["success"]
    assert msg["result"] == {"areas": {}, "floor_entities": {}}

    layout = {
        "sections": ["device:abc", "cat:mdi:lamps"],
        "cards": {"cat:mdi:lamps": ["light.b", "light.a"]},
    }
    await client.send_json_auto_id({"type": "overview_extras/set_area_layout", "area_id": "kitchen", "layout": layout})
    msg = await client.receive_json()
    assert msg["success"], msg
    await hass.async_block_till_done()

    await client.send_json_auto_id({"type": "overview_extras/arrangement"})
    msg = await client.receive_json()
    assert msg["result"]["areas"] == {"kitchen": layout}

    # Kept across restarts: written to .storage
    assert hass_storage[LAYOUT_STORAGE_KEY]["data"]["areas"] == {"kitchen": layout}

    # Reset goes back to Home Assistant's own order
    await client.send_json_auto_id({"type": "overview_extras/set_area_layout", "area_id": "kitchen", "layout": None})
    msg = await client.receive_json()
    assert msg["success"]
    assert msg["result"]["areas"] == {}


async def test_room_layout_admin_only(hass: HomeAssistant, hass_ws_client, hass_read_only_access_token) -> None:
    await _setup(hass)
    client = await hass_ws_client(hass, hass_read_only_access_token)
    await client.send_json_auto_id(
        {"type": "overview_extras/set_area_layout", "area_id": "kitchen", "layout": {"sections": [], "cards": {}}}
    )
    msg = await client.receive_json()
    assert not msg["success"]
    assert msg["error"]["code"] == "unauthorized"
    # Everyone can read it (the Overview needs it)
    await client.send_json_auto_id({"type": "overview_extras/arrangement"})
    assert (await client.receive_json())["success"]


async def test_floor_entities_from_floor_dialog(hass: HomeAssistant, hass_ws_client) -> None:
    entry = await _setup(hass)
    client = await hass_ws_client(hass)
    floor = fr.async_get(hass).async_create("Upstairs", level=1)

    await client.send_json_auto_id(
        {"type": "overview_extras/set_floor_entities", "floor_id": floor.floor_id, "entity_ids": ["light.stairs", "climate.upstairs", "light.stairs"]}
    )
    msg = await client.receive_json()
    assert msg["success"], msg
    assert msg["result"]["floor_entities"] == {floor.floor_id: ["light.stairs", "climate.upstairs"]}
    assert entry.options["floor_entities"] == {floor.floor_id: ["light.stairs", "climate.upstairs"]}

    await client.send_json_auto_id({"type": "overview_extras/arrangement"})
    msg = await client.receive_json()
    assert msg["result"]["floor_entities"] == {floor.floor_id: ["light.stairs", "climate.upstairs"]}

    # Emptying the list removes the floor
    await client.send_json_auto_id({"type": "overview_extras/set_floor_entities", "floor_id": floor.floor_id, "entity_ids": []})
    msg = await client.receive_json()
    assert msg["result"]["floor_entities"] == {}


async def test_floor_entities_from_configure(hass: HomeAssistant) -> None:
    entry = await _setup(hass)

    # No floors yet: says so instead of an empty picker
    result = await hass.config_entries.options.async_init(entry.entry_id)
    result = await hass.config_entries.options.async_configure(result["flow_id"], {"next_step_id": "floor_entities"})
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "no_floors"

    fr.async_get(hass).async_create("Upstairs", level=1)
    floor = fr.async_get(hass).async_create("Ground floor", level=0)
    hass.states.async_set("light.hall", "on")
    result = await hass.config_entries.options.async_init(entry.entry_id)
    result = await hass.config_entries.options.async_configure(result["flow_id"], {"next_step_id": "floor_entities"})
    assert result["type"] is FlowResultType.FORM
    # HA's frontend shows an empty dialog for a required field it can't give a starting value, which
    # it can't do for a floor selector. So the floor is a dropdown with a default, lowest floor first.
    field = next(iter(result["data_schema"].schema))
    assert field.default() == floor.floor_id
    picker = result["data_schema"].schema[field].serialize()["selector"]
    assert "select" in picker
    assert [o["label"] for o in picker["select"]["options"]] == ["Ground floor", "Upstairs"]
    result = await hass.config_entries.options.async_configure(result["flow_id"], {"floor": floor.floor_id})
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "floor"
    result = await hass.config_entries.options.async_configure(result["flow_id"], {"entities": ["light.hall"]})
    assert result["type"] is FlowResultType.MENU
    result = await hass.config_entries.options.async_configure(result["flow_id"], {"next_step_id": "save"})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    await hass.async_block_till_done()
    entry = hass.config_entries.async_entries(DOMAIN)[0]
    assert entry.options["floor_entities"] == {floor.floor_id: ["light.hall"]}


async def test_new_settings_in_module_url(hass: HomeAssistant) -> None:
    from custom_components.overview_extras import module_url

    url = module_url({"strip_names": False, "arrange": True})
    assert "strip_names=0" in url
    assert "arrange=1" in url
    assert "strip_names" not in module_url({})  # unset: the module's default (on) applies


async def test_floor_summaries(hass: HomeAssistant, hass_ws_client) -> None:
    """Each floor gets presence, averages, lights and power across its rooms plus its own entities."""
    from homeassistant.helpers import area_registry as ar, entity_registry as er

    assert await async_setup_component(hass, "frontend", {})
    floor = fr.async_get(hass).async_create("Upstairs", level=1)
    area_reg = ar.async_get(hass)
    ent_reg = er.async_get(hass)
    bed = area_reg.async_create("Bedroom", floor_id=floor.floor_id)
    office = area_reg.async_create("Office", floor_id=floor.floor_id)
    area_reg.async_create("Kitchen")  # no floor: not counted

    def sensor(area_id, object_id, device_class, value, unit):
        e = ent_reg.async_get_or_create("sensor", "test", object_id, suggested_object_id=object_id, original_device_class=device_class)
        if area_id:
            ent_reg.async_update_entity(e.entity_id, area_id=area_id)
        hass.states.async_set(e.entity_id, value, {"device_class": device_class, "unit_of_measurement": unit})
        return e.entity_id

    sensor(bed.id, "bed_temp", "temperature", "18.0", "°C")
    sensor(office.id, "office_temp", "temperature", "22.0", "°C")
    sensor(office.id, "desk_power", "power", "100", "W")
    landing = sensor(None, "landing_temp", "temperature", "20.0", "°C")  # tied to the floor only
    occ = ent_reg.async_get_or_create("binary_sensor", "test", "office_occ", suggested_object_id="office_occ", original_device_class="occupancy")
    ent_reg.async_update_entity(occ.entity_id, area_id=office.id)
    hass.states.async_set(occ.entity_id, "on", {"device_class": "occupancy"})

    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    await hass.config_entries.flow.async_configure(result["flow_id"], {})
    await hass.async_block_till_done()

    prefix = f"{DOMAIN}_floor_{floor.floor_id}"
    assert float(hass.states.get(f"sensor.{prefix}_temperature").state) == 20.0  # (18 + 22) / 2
    assert float(hass.states.get(f"sensor.{prefix}_power").state) == 100
    assert hass.states.get(f"binary_sensor.{prefix}_presence").state == "on"
    assert hass.states.get(f"sensor.{prefix}_temperature").attributes["floor_id"] == floor.floor_id

    # Tying the landing sensor to the floor adds it to the floor's average (after the reload)
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "overview_extras/set_floor_entities", "floor_id": floor.floor_id, "entity_ids": [landing]})
    assert (await client.receive_json())["success"]
    await hass.async_block_till_done()
    temp = hass.states.get(f"sensor.{prefix}_temperature")
    assert landing in temp.attributes["sources"]
    assert float(temp.state) == 20.0  # (18 + 22 + 20) / 3

    # Floors never become a room's own temperature sensor
    assert area_reg.async_get_area(bed.id).temperature_entity_id == f"sensor.{DOMAIN}_{bed.id}_temperature"


async def test_floor_sources_auto_with_exclusions(hass: HomeAssistant, hass_ws_client) -> None:
    """Every matching sensor on a floor feeds it by default (new ones too); removals are remembered."""
    from homeassistant.helpers import area_registry as ar, entity_registry as er

    assert await async_setup_component(hass, "frontend", {})
    floor = fr.async_get(hass).async_create("Upstairs", level=1)
    area_reg = ar.async_get(hass)
    ent_reg = er.async_get(hass)
    bed = area_reg.async_create("Bedroom", floor_id=floor.floor_id)

    def occupancy(object_id, state):
        e = ent_reg.async_get_or_create("binary_sensor", "test", object_id, suggested_object_id=object_id, original_device_class="occupancy")
        ent_reg.async_update_entity(e.entity_id, area_id=bed.id)
        hass.states.async_set(e.entity_id, state, {"device_class": "occupancy"})
        return e.entity_id

    radar = occupancy("bed_radar", "off")
    pir = occupancy("bed_pir", "on")  # false positives from the cat

    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": config_entries.SOURCE_USER})
    await hass.config_entries.flow.async_configure(result["flow_id"], {})
    await hass.async_block_till_done()
    presence_id = f"binary_sensor.{DOMAIN}_floor_{floor.floor_id}_presence"
    assert hass.states.get(presence_id).state == "on"
    assert set(hass.states.get(presence_id).attributes["sources"]) == {radar, pir}

    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "overview_extras/floor_sources", "floor_id": floor.floor_id})
    msg = await client.receive_json()
    assert set(msg["result"]["candidates"]["presence"]) == {radar, pir}
    assert msg["result"]["excluded"] == {}

    # Remove the PIR from the floor only
    await client.send_json_auto_id({"type": "overview_extras/set_floor_sources", "floor_id": floor.floor_id, "selected": {"presence": [radar]}})
    msg = await client.receive_json()
    assert msg["result"]["excluded"] == {"presence": [pir]}
    await hass.async_block_till_done()
    assert hass.states.get(presence_id).state == "off"
    assert hass.states.get(presence_id).attributes["sources"] == [radar]
    # ...the room still uses it
    assert hass.states.get(f"binary_sensor.{DOMAIN}_{bed.id}_presence").state == "on"


async def test_unknown_rooms_and_floors_rejected(hass: HomeAssistant, hass_ws_client) -> None:
    await _setup(hass)
    client = await hass_ws_client(hass)
    for msg in (
        {"type": "overview_extras/set_area_layout", "area_id": "nowhere", "layout": {"sections": [], "cards": {}}},
        {"type": "overview_extras/area_sources", "area_id": "nowhere"},
        {"type": "overview_extras/set_area_sources", "area_id": "nowhere", "selected": {}},
        {"type": "overview_extras/floor_sources", "floor_id": "nowhere"},
        {"type": "overview_extras/set_floor_sources", "floor_id": "nowhere", "selected": {}},
        {"type": "overview_extras/set_floor_entities", "floor_id": "nowhere", "entity_ids": []},
    ):
        await client.send_json_auto_id(msg)
        res = await client.receive_json()
        assert not res["success"], msg
        assert res["error"]["code"] == "not_found", msg
    # Clearing a deleted room's saved order still works.
    await client.send_json_auto_id({"type": "overview_extras/set_area_layout", "area_id": "nowhere", "layout": None})
    assert (await client.receive_json())["success"]
    # Floor entities must be entity ids.
    floor = fr.async_get(hass).async_create("Upstairs")
    await client.send_json_auto_id({"type": "overview_extras/set_floor_entities", "floor_id": floor.floor_id, "entity_ids": ["not an id"]})
    res = await client.receive_json()
    assert not res["success"]
    assert res["error"]["code"] == "invalid_format"
