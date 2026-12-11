"""Force-on/off switches for rooms whose Unified light automation had none (see force_entities.py)."""

from __future__ import annotations

from typing import Any

from homeassistant.components.switch import SwitchEntity
from homeassistant.core import HomeAssistant
from homeassistant.helpers import entity_platform
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.restore_state import RestoreEntity

from .const import DOMAIN
from .force_entities import ForceEntities, area_name, title_case, unique_id


async def async_setup_entry(hass: HomeAssistant, entry, async_add_entities: AddEntitiesCallback) -> None:
    force: ForceEntities | None = hass.data[DOMAIN].get("force")
    if force is None:
        return
    force.platform = entity_platform.async_get_current_platform()
    async_add_entities(ForceSwitch(force, area_id, kind) for area_id, kinds in force.rooms.items() for kind in kinds)


class ForceSwitch(SwitchEntity, RestoreEntity):
    """On/off, remembered across restarts. The Unified light automation acts on it."""

    _attr_should_poll = False
    _attr_has_entity_name = False

    def __init__(self, force: ForceEntities, area_id: str, kind: str) -> None:
        self._area_id = area_id
        self._kind = kind
        self._attr_unique_id = unique_id(area_id, kind)
        # The entity id comes from the name: "Office Light Force On" -> switch.office_light_force_on
        self._attr_name = f"{title_case(area_name(force.hass, area_id))} Light Force {kind.title()}"
        self._attr_icon = "mdi:lightbulb-on" if kind == "on" else "mdi:lightbulb-off"
        self._attr_is_on = False

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return {"area_id": self._area_id}

    async def async_added_to_hass(self) -> None:
        if (last := await self.async_get_last_state()) is not None:
            self._attr_is_on = last.state == "on"

    async def async_turn_on(self, **kwargs: Any) -> None:
        self._attr_is_on = True
        self.async_write_ha_state()

    async def async_turn_off(self, **kwargs: Any) -> None:
        self._attr_is_on = False
        self.async_write_ha_state()
