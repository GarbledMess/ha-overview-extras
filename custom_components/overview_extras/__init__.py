"""Overview Extras: richer room cards injected into Home Assistant's built-in Overview.

The integration serves a single frontend module and registers it as an "extra module",
so it loads on every page, including the built-in Overview (which does not load dashboard
resources). Options from the UI are passed to the module as URL query parameters.
"""

from __future__ import annotations

from pathlib import Path
from urllib.parse import urlencode

import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.components.frontend import add_extra_js_url, remove_extra_js_url
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import Event, HomeAssistant, callback
from homeassistant.helpers import area_registry as ar, config_validation as cv, floor_registry as fr
from homeassistant.helpers.debounce import Debouncer
from homeassistant.helpers.device_registry import EVENT_DEVICE_REGISTRY_UPDATED
from homeassistant.helpers.entity_registry import EVENT_ENTITY_REGISTRY_UPDATED
from homeassistant.helpers.storage import Store
from homeassistant.helpers.typing import ConfigType

from .force_entities import ForceEntities
from .keep_on import async_setup_keep_on, claim, rooms, setup_candidates
from .sources import apply_selection, candidates_by_area, floor_candidates
from .const import (
    CONF_AREA_STRIP,
    CONF_ARRANGE,
    CONF_BADGES,
    CONF_EXCLUDE_ENTITIES,
    CONF_FLOOR_ENTITIES,
    CONF_FLOOR_SOURCES_EXCLUDED,
    CONF_FLOOR_STATUS,
    CONF_KEEP_ON,
    CONF_MAX_BADGES,
    CONF_POWER_EXCLUDE,
    CONF_QUICK_LABELS,
    CONF_SHOW_GLOW,
    CONF_SHOW_POWER,
    CONF_SHOW_PRESENCE,
    CONF_SOURCES_EXCLUDED,
    CONF_STRIP_NAMES,
    DOMAIN,
    LAYOUT_STORAGE_KEY,
    LAYOUT_STORAGE_VERSION,
    PLATFORMS,
    JS_FILE,
    URL_BASE,
    VERSION,
)

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)

type OverviewExtrasConfigEntry = ConfigEntry[str]


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Serve the frontend module (once per Home Assistant start)."""
    await hass.http.async_register_static_paths(
        [StaticPathConfig(URL_BASE, str(Path(__file__).parent / "www"), False)]
    )
    websocket_api.async_register_command(hass, ws_sources)
    websocket_api.async_register_command(hass, ws_area_sources)
    websocket_api.async_register_command(hass, ws_set_area_sources)
    websocket_api.async_register_command(hass, ws_arrangement)
    websocket_api.async_register_command(hass, ws_set_area_layout)
    websocket_api.async_register_command(hass, ws_set_floor_entities)
    websocket_api.async_register_command(hass, ws_floor_sources)
    websocket_api.async_register_command(hass, ws_set_floor_sources)
    websocket_api.async_register_command(hass, ws_keep_on_rooms)
    websocket_api.async_register_command(hass, ws_keep_on_claim)
    store: Store[dict] = Store(hass, LAYOUT_STORAGE_VERSION, LAYOUT_STORAGE_KEY)
    hass.data[DOMAIN] = {"layout_store": store, "layout": (await store.async_load()) or {"areas": {}}}
    hass.data[DOMAIN]["keep_on"] = await async_setup_keep_on(hass)
    return True


def _floor_entities(hass: HomeAssistant) -> dict[str, list[str]]:
    entries = hass.config_entries.async_entries(DOMAIN)
    return entries[0].options.get(CONF_FLOOR_ENTITIES, {}) if entries else {}


def _unknown_area(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> bool:
    """Send an error and return True when msg["area_id"] isn't a room in Home Assistant."""
    if ar.async_get(hass).async_get_area(msg["area_id"]) is None:
        connection.send_error(msg["id"], websocket_api.ERR_NOT_FOUND, f"Unknown area: {msg['area_id']}")
        return True
    return False


def _unknown_floor(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> bool:
    """Send an error and return True when msg["floor_id"] isn't a floor in Home Assistant."""
    if fr.async_get(hass).async_get_floor(msg["floor_id"]) is None:
        connection.send_error(msg["id"], websocket_api.ERR_NOT_FOUND, f"Unknown floor: {msg['floor_id']}")
        return True
    return False


@websocket_api.websocket_command({vol.Required("type"): "overview_extras/arrangement"})
@callback
def ws_arrangement(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """For the Overview: the saved device order per room, and the entities tied to each floor."""
    layout = hass.data.get(DOMAIN, {}).get("layout", {"areas": {}})
    connection.send_result(msg["id"], {"areas": layout.get("areas", {}), "floor_entities": _floor_entities(hass)})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "overview_extras/set_area_layout",
        vol.Required("area_id"): str,
        # None resets the room to Home Assistant's own order.
        vol.Required("layout"): vol.Any(
            None,
            {
                vol.Required("sections"): [str],
                vol.Required("cards"): {str: [str]},
            },
        ),
    }
)
@websocket_api.require_admin
@websocket_api.async_response
async def ws_set_area_layout(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Save the order of a room page's sections and devices from the Rearrange dialog."""
    # A reset is allowed for any id, so a deleted room's saved order can still be cleared.
    if msg["layout"] is not None and _unknown_area(hass, connection, msg):
        return
    data = hass.data[DOMAIN]
    areas = dict(data["layout"].get("areas", {}))
    if msg["layout"] is None:
        areas.pop(msg["area_id"], None)
    else:
        areas[msg["area_id"]] = msg["layout"]
    data["layout"] = {**data["layout"], "areas": areas}
    await data["layout_store"].async_save(data["layout"])
    connection.send_result(msg["id"], {"areas": areas})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "overview_extras/set_floor_entities",
        vol.Required("floor_id"): str,
        vol.Required("entity_ids"): cv.entity_ids,
    }
)
@websocket_api.require_admin
@callback
def ws_set_floor_entities(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Tie entities to a floor, from the floor settings dialog. The Overview picks it up on its next refresh."""
    if _unknown_floor(hass, connection, msg):
        return
    entries = hass.config_entries.async_entries(DOMAIN)
    if not entries:
        connection.send_error(msg["id"], "not_set_up", "Overview Extras is not set up")
        return
    entry = entries[0]
    options = set_floor_entities(dict(entry.options), msg["floor_id"], msg["entity_ids"])
    if options != dict(entry.options):
        hass.config_entries.async_update_entry(entry, options=options)
        # Rebuilds the floor's summary entities (presence, averages) with the new entities.
        hass.config_entries.async_schedule_reload(entry.entry_id)
    connection.send_result(msg["id"], {"floor_entities": options.get(CONF_FLOOR_ENTITIES, {})})


@websocket_api.websocket_command({vol.Required("type"): "overview_extras/floor_sources", vol.Required("floor_id"): str})
@websocket_api.require_admin
@callback
def ws_floor_sources(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """For the floor settings dialog: what feeds the floor's summaries, and what was removed."""
    if _unknown_floor(hass, connection, msg):
        return
    entries = hass.config_entries.async_entries(DOMAIN)
    if not entries:
        connection.send_error(msg["id"], "not_set_up", "Overview Extras is not set up")
        return
    options = dict(entries[0].options)
    floor_id = msg["floor_id"]
    connection.send_result(
        msg["id"],
        {
            "candidates": floor_candidates(hass, options).get(floor_id, {}),
            "excluded": options.get(CONF_FLOOR_SOURCES_EXCLUDED, {}).get(floor_id, {}),
            "floor_entities": options.get(CONF_FLOOR_ENTITIES, {}).get(floor_id, []),
            "version": VERSION,
        },
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): "overview_extras/set_floor_sources",
        vol.Required("floor_id"): str,
        vol.Required("selected"): {str: [str]},
    }
)
@websocket_api.require_admin
@callback
def ws_set_floor_sources(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Save which of a floor's sources feed its summaries (only removals are stored)."""
    if _unknown_floor(hass, connection, msg):
        return
    entries = hass.config_entries.async_entries(DOMAIN)
    if not entries:
        connection.send_error(msg["id"], "not_set_up", "Overview Extras is not set up")
        return
    entry = entries[0]
    floor_id = msg["floor_id"]
    candidates = floor_candidates(hass, dict(entry.options)).get(floor_id, {})
    options = apply_selection(dict(entry.options), floor_id, candidates, msg["selected"], CONF_FLOOR_SOURCES_EXCLUDED)
    if options != dict(entry.options):
        hass.config_entries.async_update_entry(entry, options=options)
        hass.config_entries.async_schedule_reload(entry.entry_id)
    connection.send_result(msg["id"], {"excluded": options.get(CONF_FLOOR_SOURCES_EXCLUDED, {}).get(floor_id, {})})


def set_floor_entities(options: dict, floor_id: str, entity_ids: list[str]) -> dict:
    """Return options with a floor's entities replaced (an empty list removes the floor)."""
    floors = dict(options.get(CONF_FLOOR_ENTITIES, {}))
    ids = list(dict.fromkeys(entity_ids))
    if ids:
        floors[floor_id] = ids
    else:
        floors.pop(floor_id, None)
    return {**options, CONF_FLOOR_ENTITIES: floors}


@websocket_api.websocket_command({vol.Required("type"): "overview_extras/sources"})
@callback
def ws_sources(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Tell the frontend which sources were removed per room and category."""
    entries = hass.config_entries.async_entries(DOMAIN)
    excluded = entries[0].options.get(CONF_SOURCES_EXCLUDED, {}) if entries else {}
    connection.send_result(msg["id"], {"excluded": excluded})


@websocket_api.websocket_command({vol.Required("type"): "overview_extras/area_sources", vol.Required("area_id"): str})
@websocket_api.require_admin
@callback
def ws_area_sources(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """For the room settings dialog: a room's candidate sources and which were removed."""
    if _unknown_area(hass, connection, msg):
        return
    entries = hass.config_entries.async_entries(DOMAIN)
    if not entries:
        connection.send_error(msg["id"], "not_set_up", "Overview Extras is not set up")
        return
    area_id = msg["area_id"]
    candidates = candidates_by_area(hass).get(area_id, {})
    excluded = entries[0].options.get(CONF_SOURCES_EXCLUDED, {}).get(area_id, {})
    connection.send_result(msg["id"], {"candidates": candidates, "excluded": excluded, "version": VERSION})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "overview_extras/set_area_sources",
        vol.Required("area_id"): str,
        vol.Required("selected"): {str: [str]},
    }
)
@websocket_api.require_admin
@callback
def ws_set_area_sources(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Save a room's sources from the room settings dialog."""
    if _unknown_area(hass, connection, msg):
        return
    entries = hass.config_entries.async_entries(DOMAIN)
    if not entries:
        connection.send_error(msg["id"], "not_set_up", "Overview Extras is not set up")
        return
    entry = entries[0]
    area_id = msg["area_id"]
    candidates = candidates_by_area(hass).get(area_id, {})
    new_options = apply_selection(dict(entry.options), area_id, candidates, msg["selected"])
    if new_options != dict(entry.options):
        hass.config_entries.async_update_entry(entry, options=new_options)
        hass.config_entries.async_schedule_reload(entry.entry_id)
    connection.send_result(msg["id"], {"excluded": new_options.get(CONF_SOURCES_EXCLUDED, {}).get(area_id, {})})


@websocket_api.websocket_command({vol.Required("type"): "overview_extras/keep_on_rooms"})
@callback
def ws_keep_on_rooms(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """Rooms whose lights can be kept on (their Unified light force-on helpers), and any hold's end."""
    keep_on = hass.data[DOMAIN]["keep_on"]
    result: dict = {"rooms": {area_id: {"entities": ids, "ends": keep_on.ends(area_id)} for area_id, ids in rooms(hass).items()}}
    # Admins also get the light automations still needing force helpers; their browser adds them.
    entries = hass.config_entries.async_entries(DOMAIN)
    if connection.user.is_admin and entries and entries[0].options.get(CONF_KEEP_ON, True):
        result["setup"] = setup_candidates(hass)
    connection.send_result(msg["id"], result)


@websocket_api.websocket_command({vol.Required("type"): "overview_extras/keep_on_claim", vol.Required("automation_id"): str})
@websocket_api.require_admin
@callback
def ws_keep_on_claim(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict) -> None:
    """An admin's browser asks to add an automation's helpers; only one gets the go-ahead at a time."""
    connection.send_result(msg["id"], {"ok": claim(hass, msg["automation_id"])})


def module_url(options: dict) -> str:
    """Build the module URL, carrying the options as query parameters."""
    params: dict[str, str] = {"enhance_overview": "1"}
    for key in (CONF_POWER_EXCLUDE, CONF_EXCLUDE_ENTITIES, CONF_BADGES):
        if options.get(key):
            params[key] = ",".join(options[key])
    if options.get(CONF_MAX_BADGES) is not None:
        params[CONF_MAX_BADGES] = str(int(options[CONF_MAX_BADGES]))
    for key in (CONF_SHOW_GLOW, CONF_SHOW_POWER, CONF_SHOW_PRESENCE, CONF_AREA_STRIP, CONF_QUICK_LABELS, CONF_KEEP_ON, CONF_STRIP_NAMES, CONF_ARRANGE, CONF_FLOOR_STATUS):
        if key in options:
            params[key] = "1" if options[key] else "0"
    # Version last: busts the browser cache on upgrade.
    params["v"] = VERSION
    return f"{URL_BASE}/{JS_FILE}?{urlencode(params, safe=',')}"


async def async_setup_entry(hass: HomeAssistant, entry: OverviewExtrasConfigEntry) -> bool:
    """Inject the module into every frontend page and create the per-room entities."""
    url = module_url(dict(entry.options))
    add_extra_js_url(hass, url)
    entry.runtime_data = url
    force = None
    if entry.options.get(CONF_KEEP_ON, True):
        # Force-on/off switches for light automations that have none (Keep lights on).
        force = ForceEntities(hass)
        await force.async_load()
    hass.data[DOMAIN]["force"] = force
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    if force is not None:
        force.async_start(entry)
    _watch_for_new_sources(hass, entry)
    return True


def _watch_for_new_sources(hass: HomeAssistant, entry: OverviewExtrasConfigEntry) -> None:
    """Reload when rooms gain or lose candidate entities, so new ones are included automatically.

    Also when rooms move between floors or floors come and go, for the floor summaries.
    """

    def _snapshot():
        floors = tuple(sorted(f.floor_id for f in fr.async_get(hass).async_list_floors()))
        area_floors = tuple(sorted((a.id, a.floor_id or "") for a in ar.async_get(hass).async_list_areas()))
        return candidates_by_area(hass), floors, area_floors

    snapshot = _snapshot()

    async def _check() -> None:
        nonlocal snapshot
        current = _snapshot()
        if current != snapshot:
            snapshot = current
            hass.config_entries.async_schedule_reload(entry.entry_id)

    debouncer = Debouncer(hass, __name__, cooldown=10, immediate=False, function=_check)

    @callback
    def _registry_changed(event: Event) -> None:
        debouncer.async_schedule_call()

    entry.async_on_unload(hass.bus.async_listen(EVENT_ENTITY_REGISTRY_UPDATED, _registry_changed))
    entry.async_on_unload(hass.bus.async_listen(EVENT_DEVICE_REGISTRY_UPDATED, _registry_changed))
    entry.async_on_unload(hass.bus.async_listen(ar.EVENT_AREA_REGISTRY_UPDATED, _registry_changed))
    entry.async_on_unload(hass.bus.async_listen(fr.EVENT_FLOOR_REGISTRY_UPDATED, _registry_changed))
    entry.async_on_unload(debouncer.async_shutdown)


async def async_unload_entry(hass: HomeAssistant, entry: OverviewExtrasConfigEntry) -> bool:
    """Stop injecting the module and remove the per-room entities."""
    try:
        remove_extra_js_url(hass, entry.runtime_data)
    except (KeyError, ValueError):
        pass
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    hass.data[DOMAIN]["force"] = None
    return unloaded


async def async_remove_entry(hass: HomeAssistant, entry: OverviewExtrasConfigEntry) -> None:
    """Give rooms back their own temperature/humidity setting when the integration is removed."""
    area_reg = ar.async_get(hass)
    prefix = f"sensor.{DOMAIN}_"
    for area in list(area_reg.areas.values()):
        changes = {}
        if (area.temperature_entity_id or "").startswith(prefix):
            changes["temperature_entity_id"] = None
        if (area.humidity_entity_id or "").startswith(prefix):
            changes["humidity_entity_id"] = None
        if changes:
            area_reg.async_update(area.id, **changes)
