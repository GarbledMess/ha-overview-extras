"""Work out which entities feed each room's extras."""

from __future__ import annotations

from homeassistant.core import HomeAssistant
from homeassistant.helpers import area_registry as ar, device_registry as dr, entity_registry as er, floor_registry as fr

from .const import (
    CATEGORIES,
    CONF_FLOOR_ENTITIES,
    CONF_FLOOR_SOURCES_EXCLUDED,
    CONF_SOURCES_EXCLUDED,
    DOMAIN,
    PRESENCE_CLASSES,
)


def _category(hass: HomeAssistant, entry: er.RegistryEntry) -> str | None:
    domain = entry.domain
    if domain == "light":
        return "lights"
    if domain not in ("sensor", "binary_sensor"):
        return None
    device_class = entry.device_class or entry.original_device_class
    if device_class is None and (state := hass.states.get(entry.entity_id)):
        device_class = state.attributes.get("device_class")
    if domain == "sensor" and device_class in ("temperature", "humidity", "power"):
        return device_class
    if domain == "binary_sensor" and device_class in PRESENCE_CLASSES:
        return "presence"
    return None


def candidates_by_area(hass: HomeAssistant) -> dict[str, dict[str, list[str]]]:
    """Every entity that could feed a room, grouped by room and category.

    Same rules as the frontend: an entity belongs to a room if it, or its device, is
    assigned there. Hidden, disabled, config/diagnostic and our own entities are skipped.
    """
    ent_reg = er.async_get(hass)
    dev_reg = dr.async_get(hass)
    out: dict[str, dict[str, list[str]]] = {}
    for entry in ent_reg.entities.values():
        if entry.platform == DOMAIN or entry.disabled_by or entry.hidden_by or entry.entity_category:
            continue
        area_id = entry.area_id
        if area_id is None and entry.device_id and (device := dev_reg.async_get(entry.device_id)):
            area_id = device.area_id
        if area_id is None:
            continue
        if (category := _category(hass, entry)) is None:
            continue
        out.setdefault(area_id, {c: [] for c in CATEGORIES})[category].append(entry.entity_id)
    for cats in out.values():
        for ids in cats.values():
            ids.sort()
    return out


def _category_of(hass: HomeAssistant, entity_id: str) -> str | None:
    """Category of any entity, in the registry or not."""
    if (entry := er.async_get(hass).async_get(entity_id)) is not None:
        return None if entry.platform == DOMAIN else _category(hass, entry)
    domain = entity_id.partition(".")[0]
    if domain == "light":
        return "lights"
    state = hass.states.get(entity_id)
    device_class = state.attributes.get("device_class") if state else None
    if domain == "sensor" and device_class in ("temperature", "humidity", "power"):
        return device_class
    if domain == "binary_sensor" and device_class in PRESENCE_CLASSES:
        return "presence"
    return None


def floor_candidates(hass: HomeAssistant, options: dict, rooms: dict | None = None) -> dict[str, dict[str, list[str]]]:
    """Per floor, everything that could feed its summaries: its rooms' chosen sources plus the
    entities tied to the floor itself. Picked up automatically; the user only removes.

    Pass `rooms` (from selected_sources) when the caller already has it, to skip a registry scan."""
    if rooms is None:
        rooms = selected_sources(hass, options)
    floor_entities = options.get(CONF_FLOOR_ENTITIES, {})
    areas = ar.async_get(hass).async_list_areas()
    out: dict[str, dict[str, list[str]]] = {}
    for floor in fr.async_get(hass).async_list_floors():
        cats: dict[str, set[str]] = {c: set() for c in CATEGORIES}
        for area in areas:
            if area.floor_id == floor.floor_id:
                for cat, ids in rooms.get(area.id, {}).items():
                    cats[cat].update(ids)
        for entity_id in floor_entities.get(floor.floor_id, []):
            if (cat := _category_of(hass, entity_id)) is not None:
                cats[cat].add(entity_id)
        if any(cats.values()):
            out[floor.floor_id] = {c: sorted(ids) for c, ids in cats.items()}
    return out


def floor_sources(hass: HomeAssistant, options: dict, rooms: dict | None = None) -> dict[str, dict[str, list[str]]]:
    """Floor candidates minus what the user removed for that floor."""
    removed = options.get(CONF_FLOOR_SOURCES_EXCLUDED, {})
    return {
        floor_id: {cat: [e for e in ids if e not in removed.get(floor_id, {}).get(cat, [])] for cat, ids in cats.items()}
        for floor_id, cats in floor_candidates(hass, options, rooms).items()
    }


def excluded(options: dict, area_id: str, category: str) -> set[str]:
    """Sources the user removed for this room and category."""
    return set(options.get(CONF_SOURCES_EXCLUDED, {}).get(area_id, {}).get(category, []))


def selected_sources(hass: HomeAssistant, options: dict) -> dict[str, dict[str, list[str]]]:
    """Candidates minus what the user removed."""
    return {
        area_id: {cat: [e for e in ids if e not in excluded(options, area_id, cat)] for cat, ids in cats.items()}
        for area_id, cats in candidates_by_area(hass).items()
    }


def apply_selection(
    options: dict,
    area_id: str,
    candidates: dict[str, list[str]],
    selected: dict[str, list[str]],
    key: str = CONF_SOURCES_EXCLUDED,
) -> dict:
    """New options after the user picked `selected` for a room, or a floor with
    key=CONF_FLOOR_SOURCES_EXCLUDED (stores only what was removed)."""
    all_excluded = dict(options.get(key, {}))
    room_excluded = all_excluded.get(area_id, {})
    new_room: dict[str, list[str]] = {}
    for cat in CATEGORIES:
        cands = candidates.get(cat, [])
        if cat in selected:
            chosen = set(selected[cat])
            removed = {e for e in cands if e not in chosen}
        else:  # category not shown/edited: keep what was there
            removed = {e for e in room_excluded.get(cat, []) if e in cands}
        # Keep earlier removals of entities that are temporarily gone, so they stay removed.
        removed |= {e for e in room_excluded.get(cat, []) if e not in cands}
        if removed:
            new_room[cat] = sorted(removed)
    all_excluded.pop(area_id, None)
    if new_room:
        all_excluded[area_id] = new_room
    return {**options, key: all_excluded}
