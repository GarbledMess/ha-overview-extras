"""Keep a room's lights on for a set time, through its Unified light force-on helpers.

The Unified light blueprint already holds a room's lights on while any of its Force-On
Entities is on (and stops every automatic off). So "keep the lights on for an hour" is: turn
those helpers on now, and off again in an hour. The rooms come from the automations that use
the blueprint, by the area of their lights.

Automations missing a force-on or force-off entity get one: Overview Extras creates its own
switch entities for the room ("Office Light Force On" / "Off", see switch.py) and adds them to
the automation in automations.yaml, as the automation editor's Save would (see `async_wire`).

A timed hold is dropped, without touching anything, once something else turns all its helpers
off (a Neutral tag, a person, the blueprint's midnight reset). End times are stored, so a hold
still ends on time across restarts, and one that ended while Home Assistant was down ends at
start-up.
"""

from __future__ import annotations

import logging
from datetime import datetime, timedelta
from typing import Any

import voluptuous as vol

from homeassistant.core import CALLBACK_TYPE, Context, Event, HomeAssistant, ServiceCall, callback
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import area_registry as ar, device_registry as dr, entity_registry as er
from homeassistant.helpers.event import async_track_point_in_utc_time, async_track_state_change_event
from homeassistant.helpers.start import async_at_started
from homeassistant.helpers.storage import Store
from homeassistant.util import dt as dt_util

from .const import DOMAIN, KEEP_ON_STORAGE_KEY, KEEP_ON_STORAGE_VERSION, LIGHT_BLUEPRINT, MAX_KEEP_ON_MINUTES

_LOGGER = logging.getLogger(__name__)

SERVICE_KEEP_LIGHTS_ON = "keep_lights_on"
SERVICE_SCHEMA = vol.Schema(
    {
        vol.Required("area_id"): str,
        vol.Required("minutes"): vol.All(vol.Coerce(int), vol.Range(min=0, max=MAX_KEEP_ON_MINUTES)),
    }
)


def _as_list(value: Any) -> list[str]:
    if isinstance(value, str):
        return [value]
    return [v for v in value or [] if isinstance(v, str)]


def _blueprint_automations(hass: HomeAssistant) -> list[tuple[Any, dict]]:
    """(automation entity, its inputs) for every automation that uses the Unified light blueprint."""
    from homeassistant.components.automation import DATA_COMPONENT

    component = hass.data.get(DATA_COMPONENT)
    if component is None:
        return []
    out = []
    for entity in component.entities:
        use = blueprint_config(entity)
        if str(use.get("path", "")).replace("\\", "/").endswith(LIGHT_BLUEPRINT):
            out.append((entity, use.get("input") or {}))
    return out


def blueprint_config(entity: Any) -> dict:
    """An automation's `use_blueprint` block (path and inputs), or {}.

    Home Assistant keeps it on the automation entity as `raw_blueprint_inputs` since 2026.12 and
    as `_blueprint_inputs` before. `raw_config` is the config with the blueprint already applied,
    so it only has `use_blueprint` for an automation whose blueprint failed to load.
    """
    for attr in ("raw_blueprint_inputs", "_blueprint_inputs", "raw_config"):
        config = getattr(entity, attr, None)
        if isinstance(config, dict) and isinstance(use := config.get("use_blueprint"), dict):
            return use
    return {}


def _helpers(inputs: dict, key: str) -> list[str]:
    return [e for e in _as_list(inputs.get(key)) if e.split(".")[0] in ("input_boolean", "switch")]


def _light_areas(hass: HomeAssistant, inputs: dict) -> set[str]:
    """The rooms an automation's lights are in (the entity's own area, else its device's)."""
    ent_reg = er.async_get(hass)
    dev_reg = dr.async_get(hass)
    area_reg = ar.async_get(hass)
    areas = set()
    for light in _as_list(inputs.get("light_entities")):
        entry = ent_reg.async_get(light)
        area_id = entry.area_id if entry else None
        if area_id is None and entry and entry.device_id and (device := dev_reg.async_get(entry.device_id)):
            area_id = device.area_id
        if area_id and area_reg.async_get_area(area_id):
            areas.add(area_id)
    return areas


def rooms(hass: HomeAssistant) -> dict[str, list[str]]:
    """{area_id: force-on entities} for rooms whose Unified light automation has force-on helpers.

    A room is the area of the automation's lights. Several automations in a room (e.g. lights
    and a plug) pool their helpers.
    """
    out: dict[str, list[str]] = {}
    for _entity, inputs in _blueprint_automations(hass):
        force_on = _helpers(inputs, "force_on_entities")
        if not force_on:
            continue
        for area_id in _light_areas(hass, inputs):
            ids = out.setdefault(area_id, [])
            ids.extend(e for e in force_on if e not in ids)
    return out


def setup_candidates(hass: HomeAssistant) -> dict[str, list[dict]]:
    """Unified light automations missing a force-on or force-off helper, by room.

    {area_id: [{"entity_id", "id", "name", "force_on", "force_off"}]}, where force_on/force_off
    say which it already has. Only automations the automation editor can save qualify: the ones
    in automations.yaml with an id (every automation made in the UI).
    """
    out: dict[str, list[dict]] = {}
    for entity, inputs in _blueprint_automations(hass):
        has_on = bool(_helpers(inputs, "force_on_entities"))
        has_off = bool(_helpers(inputs, "force_off_entities"))
        if (has_on and has_off) or not entity.unique_id:
            continue
        for area_id in sorted(_light_areas(hass, inputs)):
            out.setdefault(area_id, []).append(
                {"entity_id": entity.entity_id, "id": entity.unique_id, "name": entity.name, "force_on": has_on, "force_off": has_off}
            )
            break  # one room names the helpers
    return out


async def _switch(hass: HomeAssistant, service: str, entities: list[str], context: Context | None) -> None:
    """turn_on/turn_off, per domain (input_boolean, switch)."""
    for domain in sorted({e.split(".")[0] for e in entities}):
        ids = [e for e in entities if e.startswith(f"{domain}.")]
        await hass.services.async_call(domain, service, {"entity_id": ids}, blocking=True, context=context)


class KeepOn:
    """Timed holds, one per room: {area_id: {"ends": iso, "entities": [...]}}."""

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass
        self._store: Store[dict] = Store(hass, KEEP_ON_STORAGE_VERSION, KEEP_ON_STORAGE_KEY)
        self._holds: dict[str, dict] = {}
        self._unsubs: dict[str, list[CALLBACK_TYPE]] = {}

    async def async_load(self) -> None:
        self._holds = ((await self._store.async_load()) or {}).get("holds", {})

        @callback
        def _started(_hass: HomeAssistant) -> None:
            # After start-up, so the helpers' states are restored before we look at them.
            now = dt_util.utcnow()
            for area_id, hold in list(self._holds.items()):
                ends = dt_util.parse_datetime(hold.get("ends", ""))
                if ends is None or ends <= now:
                    self.hass.async_create_task(self._end(area_id))
                else:
                    self._watch(area_id, ends)

        async_at_started(self.hass, _started)

    def ends(self, area_id: str) -> str | None:
        return self._holds.get(area_id, {}).get("ends")

    async def async_keep_on(self, area_id: str, minutes: int, context: Context | None = None) -> str | None:
        """Hold a room's lights on for `minutes` from now (replacing any time left); 0 ends the hold."""
        if minutes <= 0:
            await self._end(area_id, context, always=True)
            return None
        entities = rooms(self.hass).get(area_id)
        if not entities:
            raise ServiceValidationError(
                f"No Unified light automation with Force-On Entities controls the lights in {area_id}"
            )
        self._cancel(area_id)
        ends = dt_util.utcnow() + timedelta(minutes=minutes)
        self._holds[area_id] = {"ends": ends.isoformat(), "entities": entities}
        self._save()
        await _switch(self.hass, "turn_on", entities, context)
        self._watch(area_id, ends)
        return self._holds[area_id]["ends"]

    def _watch(self, area_id: str, ends: datetime) -> None:
        self._cancel(area_id)
        entities = self._holds[area_id]["entities"]

        @callback
        def _expired(_now: datetime) -> None:
            self.hass.async_create_task(self._end(area_id))

        @callback
        def _changed(event: Event) -> None:
            # Lifted some other way (a Neutral tag, a person, the midnight reset): forget the hold.
            if all((s := self.hass.states.get(e)) is None or s.state != "on" for e in entities):
                self._drop(area_id)

        self._unsubs[area_id] = [
            async_track_point_in_utc_time(self.hass, _expired, ends),
            async_track_state_change_event(self.hass, entities, _changed),
        ]

    async def _end(self, area_id: str, context: Context | None = None, always: bool = False) -> None:
        """Turn the hold's helpers off. `always` (a Stop press) also covers a room with no timed hold."""
        hold = self._holds.get(area_id)
        entities = hold["entities"] if hold else (rooms(self.hass).get(area_id, []) if always else [])
        self._drop(area_id)
        on = [e for e in entities if (s := self.hass.states.get(e)) is not None and s.state == "on"]
        if on:
            await _switch(self.hass, "turn_off", on, context)

    def _drop(self, area_id: str) -> None:
        self._cancel(area_id)
        if self._holds.pop(area_id, None) is not None:
            self._save()

    def _cancel(self, area_id: str) -> None:
        for unsub in self._unsubs.pop(area_id, []):
            unsub()

    def _save(self) -> None:
        self._store.async_delay_save(lambda: {"holds": self._holds}, 1)


async def async_setup_keep_on(hass: HomeAssistant) -> KeepOn:
    keep_on = KeepOn(hass)
    await keep_on.async_load()

    async def _service(call: ServiceCall) -> None:
        await keep_on.async_keep_on(call.data["area_id"], call.data["minutes"], call.context)

    hass.services.async_register(DOMAIN, SERVICE_KEEP_LIGHTS_ON, _service, schema=SERVICE_SCHEMA)
    return keep_on
