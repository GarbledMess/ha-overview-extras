"""Per-room occupancy: on when any of the room's chosen presence sensors is on."""

from __future__ import annotations

from homeassistant.components.binary_sensor import BinarySensorDeviceClass, BinarySensorEntity
from homeassistant.core import HomeAssistant
from homeassistant.helpers import area_registry as ar, floor_registry as fr
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .entity import RoomSummaryEntity
from .sources import floor_sources, selected_sources


async def async_setup_entry(hass: HomeAssistant, entry, async_add_entities: AddEntitiesCallback) -> None:
    area_reg = ar.async_get(hass)
    floor_reg = fr.async_get(hass)
    options = dict(entry.options)
    rooms = selected_sources(hass, options)  # one registry scan for rooms and floors
    async_add_entities(
        [
            *(
                RoomOccupancy(area_id, area.name, "presence", "occupancy", cats["presence"])
                for area_id, cats in rooms.items()
                if cats["presence"] and (area := area_reg.async_get_area(area_id)) is not None
            ),
            # A floor is occupied when any of its rooms (or its own presence sensors) is.
            *(
                RoomOccupancy(floor_id, floor.name, "presence", "occupancy", cats["presence"], floor_id=floor_id)
                for floor_id, cats in floor_sources(hass, options, rooms).items()
                if cats["presence"] and (floor := floor_reg.async_get_floor(floor_id)) is not None
            ),
        ]
    )


class RoomOccupancy(RoomSummaryEntity, BinarySensorEntity):
    _attr_device_class = BinarySensorDeviceClass.OCCUPANCY

    def _platform_domain(self) -> str:
        return "binary_sensor"

    def _recompute(self) -> None:
        states = list(self._states(self.hass))
        self._attr_is_on = any(s.state == "on" for s in states)
        self._attr_available = bool(states)
