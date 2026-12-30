"""The force switches Overview Extras 0.8.1 created, kept only until they're replaced.

0.8.1 gave light automations missing a force entity its own switches (switch.<room>_light_force_on
/ _off). Real helpers replace them now (input_boolean, see keep_on.setup_candidates and the
frontend), so a switch is still served while an automation uses it and removed once none does.
Checked when Home Assistant has started and after every automation reload.
"""

from __future__ import annotations

import logging

from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import area_registry as ar, entity_registry as er
from homeassistant.helpers.debounce import Debouncer
from homeassistant.helpers.start import async_at_started
from homeassistant.helpers.storage import Store

from .const import DOMAIN
from .keep_on import our_switches_in_use

_LOGGER = logging.getLogger(__name__)

STORAGE_KEY = f"{DOMAIN}.force_entities"
EVENT_AUTOMATION_RELOADED = "automation_reloaded"


def unique_id(area_id: str, kind: str) -> str:
    return f"{area_id}_light_force_{kind}"


class ForceEntities:
    """Which rooms still have one of our old switches: {area_id: ["on", "off"]}."""

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass
        self._store: Store[dict] = Store(hass, 1, STORAGE_KEY)
        self.rooms: dict[str, list[str]] = {}
        self.platform = None  # the switch platform, set by switch.py

    async def async_load(self) -> None:
        self.rooms = ((await self._store.async_load()) or {}).get("rooms", {})

    @callback
    def async_start(self, entry) -> None:
        debouncer = Debouncer(self.hass, _LOGGER, cooldown=2, immediate=False, function=self.async_cleanup)

        @callback
        def _schedule(*_args) -> None:
            debouncer.async_schedule_call()

        entry.async_on_unload(self.hass.bus.async_listen(EVENT_AUTOMATION_RELOADED, _schedule))
        entry.async_on_unload(async_at_started(self.hass, _schedule))
        entry.async_on_unload(debouncer.async_shutdown)

    async def async_cleanup(self) -> None:
        """Remove our switches that no light automation uses any more."""
        if not self.rooms:
            return
        in_use = our_switches_in_use(self.hass)
        ent_reg = er.async_get(self.hass)
        changed = False
        for area_id, kinds in list(self.rooms.items()):
            for kind in list(kinds):
                entity_id = ent_reg.async_get_entity_id("switch", DOMAIN, unique_id(area_id, kind))
                if entity_id in in_use:
                    continue
                if entity_id:
                    ent_reg.async_remove(entity_id)
                    _LOGGER.info("Removed %s: replaced by a helper", entity_id)
                kinds.remove(kind)
                changed = True
            if not kinds:
                del self.rooms[area_id]
        if changed:
            self._store.async_delay_save(lambda: {"rooms": self.rooms}, 1)


def area_name(hass: HomeAssistant, area_id: str) -> str:
    area = ar.async_get(hass).async_get_area(area_id)
    return area.name if area else area_id


def title_case(text: str) -> str:
    """'living room' -> 'Living Room': each word capitalised, the rest left as typed."""
    return " ".join(w[:1].upper() + w[1:] for w in text.split(" "))
