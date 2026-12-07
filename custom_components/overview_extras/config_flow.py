"""Config and options flow for Overview Extras."""

from __future__ import annotations

from typing import Any

import voluptuous as vol

from homeassistant.config_entries import (
    ConfigEntry,
    ConfigFlow,
    ConfigFlowResult,
    OptionsFlowWithReload,
)
from homeassistant.core import callback
from homeassistant.helpers import area_registry as ar, floor_registry as fr
from homeassistant.helpers.selector import (
    AreaSelector,
    AreaSelectorConfig,
    BooleanSelector,
    EntitySelector,
    EntitySelectorConfig,
    NumberSelector,
    NumberSelectorConfig,
    NumberSelectorMode,
    SelectOptionDict,
    SelectSelector,
    SelectSelectorConfig,
    SelectSelectorMode,
)

from .sources import apply_selection, candidates_by_area, floor_candidates
from .const import (
    BADGE_OPTIONS,
    CONF_AREA_STRIP,
    CONF_ARRANGE,
    CONF_BADGES,
    CONF_EXCLUDE_ENTITIES,
    CONF_FLOOR_ENTITIES,
    CONF_FLOOR_SOURCES_EXCLUDED,
    CONF_FLOOR_STATUS,
    CONF_KEEP_ON,
    CONF_MAX_BADGES,
    CONF_QUICK_LABELS,
    CONF_SHOW_GLOW,
    CONF_SHOW_POWER,
    CONF_SHOW_PRESENCE,
    CONF_SET_PRIMARY,
    CONF_UPDATE_INTERVAL,
    DEFAULT_UPDATE_INTERVAL,
    CONF_SOURCES_EXCLUDED,
    CONF_STRIP_NAMES,
    CATEGORIES,
    DEFAULT_BADGES,
    DEFAULT_MAX_BADGES,
    DOMAIN,
)


class OverviewExtrasConfigFlow(ConfigFlow, domain=DOMAIN):
    """Add Overview Extras from the UI."""

    VERSION = 1

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        """Confirm and create the (single) entry."""
        await self.async_set_unique_id(DOMAIN)
        self._abort_if_unique_id_configured()
        if user_input is not None:
            return self.async_create_entry(title="Overview Extras", data={})
        return self.async_show_form(step_id="user")

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OverviewExtrasOptionsFlow:
        """Settings dialog."""
        return OverviewExtrasOptionsFlow()


class OverviewExtrasOptionsFlow(OptionsFlowWithReload):
    """Settings. Saving reloads the entry, which re-injects the module and rebuilds the room entities."""

    def __init__(self) -> None:
        self._options: dict[str, Any] | None = None
        self._area_id: str | None = None
        self._floor_id: str | None = None

    @property
    def _opts(self) -> dict[str, Any]:
        if self._options is None:
            self._options = dict(self.config_entry.options)
        return self._options

    async def async_step_init(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        """Choose what to change."""
        return self.async_show_menu(step_id="init", menu_options=["room_sources", "floor_entities", "settings", "save"])

    async def async_step_save(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        return self.async_create_entry(data=self._opts)

    # ---- Room sources -------------------------------------------------------

    async def async_step_room_sources(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        """Pick a room."""
        if user_input is not None:
            self._area_id = user_input["area"]
            return await self.async_step_room()
        return self.async_show_form(
            step_id="room_sources",
            data_schema=vol.Schema({vol.Required("area"): AreaSelector(AreaSelectorConfig())}),
        )

    async def async_step_room(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        """Untick sources to leave them out. Everything is ticked by default; new entities join automatically."""
        area_id = self._area_id
        candidates = candidates_by_area(self.hass).get(area_id, {c: [] for c in CATEGORIES})
        room_excluded = self._opts.get(CONF_SOURCES_EXCLUDED, {}).get(area_id, {})

        if user_input is not None:
            self._options = apply_selection(self._opts, area_id, candidates, {c: user_input.get(c, []) for c in CATEGORIES if candidates[c]})
            return await self.async_step_init()

        fields: dict = {}
        for cat in CATEGORIES:
            if not candidates[cat]:
                continue
            default = [e for e in candidates[cat] if e not in room_excluded.get(cat, [])]
            fields[vol.Optional(cat, default=default)] = EntitySelector(
                EntitySelectorConfig(include_entities=candidates[cat], multiple=True)
            )
        area = ar.async_get(self.hass).async_get_area(area_id)
        name = area.name if area else area_id
        if not fields:
            return self.async_abort(reason="no_sources", description_placeholders={"area": name})
        return self.async_show_form(
            step_id="room",
            data_schema=vol.Schema(fields),
            description_placeholders={"area": name},
        )

    # ---- Floor entities -----------------------------------------------------

    async def async_step_floor_entities(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        """Pick a floor."""
        floors = sorted(
            fr.async_get(self.hass).async_list_floors(),
            key=lambda f: (f.level is None, f.level if f.level is not None else 0, f.name.lower()),
        )
        if not floors:
            return self.async_abort(reason="no_floors")
        if user_input is not None:
            self._floor_id = user_input["floor"]
            return await self.async_step_floor()
        # A plain dropdown rather than FloorSelector: HA's frontend (2026.12) can't build the form's
        # starting value for a required floor picker, and shows an empty dialog instead.
        return self.async_show_form(
            step_id="floor_entities",
            data_schema=vol.Schema(
                {
                    vol.Required("floor", default=floors[0].floor_id): SelectSelector(
                        SelectSelectorConfig(
                            options=[SelectOptionDict(value=f.floor_id, label=f.name) for f in floors],
                            mode=SelectSelectorMode.DROPDOWN,
                        )
                    )
                }
            ),
        )

    async def async_step_floor(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        """Entities tied to the floor, and which of the floor's sensors feed its status badges."""
        from . import set_floor_entities  # avoid an import cycle at module load

        floor_id = self._floor_id
        candidates = floor_candidates(self.hass, self._opts).get(floor_id, {c: [] for c in CATEGORIES})
        if user_input is not None:
            selected = {c: user_input.get(c, []) for c in CATEGORIES if candidates.get(c)}
            options = apply_selection(self._opts, floor_id, candidates, selected, CONF_FLOOR_SOURCES_EXCLUDED)
            self._options = set_floor_entities(options, floor_id, user_input.get("entities", []))
            return await self.async_step_init()
        floor = fr.async_get(self.hass).async_get_floor(floor_id)
        current = self._opts.get(CONF_FLOOR_ENTITIES, {}).get(floor_id, [])
        removed = self._opts.get(CONF_FLOOR_SOURCES_EXCLUDED, {}).get(floor_id, {})
        fields: dict = {vol.Optional("entities", default=current): EntitySelector(EntitySelectorConfig(multiple=True))}
        for cat in CATEGORIES:
            if candidates.get(cat):
                default = [e for e in candidates[cat] if e not in removed.get(cat, [])]
                fields[vol.Optional(cat, default=default)] = EntitySelector(
                    EntitySelectorConfig(include_entities=candidates[cat], multiple=True)
                )
        return self.async_show_form(
            step_id="floor",
            data_schema=vol.Schema(fields),
            description_placeholders={"floor": floor.name if floor else floor_id},
        )

    # ---- General settings ---------------------------------------------------

    async def async_step_settings(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        """Show and save the general settings."""
        if user_input is not None:
            self._opts.update(user_input)
            return await self.async_step_init()

        o = self._opts
        schema = vol.Schema(
            {
                vol.Optional(CONF_SHOW_GLOW, default=o.get(CONF_SHOW_GLOW, True)): BooleanSelector(),
                vol.Optional(CONF_SHOW_POWER, default=o.get(CONF_SHOW_POWER, True)): BooleanSelector(),
                vol.Optional(CONF_SHOW_PRESENCE, default=o.get(CONF_SHOW_PRESENCE, True)): BooleanSelector(),
                vol.Optional(CONF_AREA_STRIP, default=o.get(CONF_AREA_STRIP, True)): BooleanSelector(),
                vol.Optional(CONF_STRIP_NAMES, default=o.get(CONF_STRIP_NAMES, True)): BooleanSelector(),
                vol.Optional(CONF_ARRANGE, default=o.get(CONF_ARRANGE, True)): BooleanSelector(),
                vol.Optional(CONF_FLOOR_STATUS, default=o.get(CONF_FLOOR_STATUS, True)): BooleanSelector(),
                vol.Optional(CONF_QUICK_LABELS, default=o.get(CONF_QUICK_LABELS, True)): BooleanSelector(),
                vol.Optional(CONF_KEEP_ON, default=o.get(CONF_KEEP_ON, True)): BooleanSelector(),
                vol.Optional(CONF_SET_PRIMARY, default=o.get(CONF_SET_PRIMARY, True)): BooleanSelector(),
                vol.Optional(CONF_UPDATE_INTERVAL, default=o.get(CONF_UPDATE_INTERVAL, DEFAULT_UPDATE_INTERVAL)): NumberSelector(
                    NumberSelectorConfig(min=5, max=600, step=5, mode=NumberSelectorMode.BOX, unit_of_measurement="s")
                ),
                vol.Optional(CONF_BADGES, default=o.get(CONF_BADGES, DEFAULT_BADGES)): SelectSelector(
                    SelectSelectorConfig(
                        options=BADGE_OPTIONS,
                        multiple=True,
                        mode=SelectSelectorMode.LIST,
                        translation_key=CONF_BADGES,
                    )
                ),
                vol.Optional(CONF_MAX_BADGES, default=o.get(CONF_MAX_BADGES, DEFAULT_MAX_BADGES)): NumberSelector(
                    NumberSelectorConfig(min=1, max=6, step=1, mode=NumberSelectorMode.BOX)
                ),
                vol.Optional(CONF_EXCLUDE_ENTITIES, default=o.get(CONF_EXCLUDE_ENTITIES, [])): EntitySelector(
                    EntitySelectorConfig(multiple=True)
                ),
            }
        )
        return self.async_show_form(step_id="settings", data_schema=schema)
