"""Force-on/off entities for rooms whose Unified light automation has none.

Each such room gets switches from this integration, "Office Light Force On" and "Office Light
Force Off" (switch.office_light_force_on / _off). They are added to the automation's Force-On
and Force-Off Entities in automations.yaml, as saving it in the automation editor would, and the
automation is reloaded. Nothing to create or pick by hand. A persistent notification says what
was changed.

It runs when Home Assistant has started and whenever automations are reloaded (so a new light
automation is picked up). Automations that already have a force entity of a kind keep it; only
the missing kind is added. Hand-written automations with no `id` are left alone, as the editor
can't save them either.
"""

from __future__ import annotations

import asyncio
import logging

from homeassistant.components import persistent_notification
from homeassistant.core import Event, HomeAssistant, callback
from homeassistant.helpers import area_registry as ar, entity_registry as er
from homeassistant.helpers.debounce import Debouncer
from homeassistant.helpers.start import async_at_started
from homeassistant.helpers.storage import Store
from homeassistant.util.file import write_utf8_file_atomic
from homeassistant.util.yaml import dump, load_yaml

from .const import DOMAIN
from .keep_on import _as_list, setup_candidates

_LOGGER = logging.getLogger(__name__)

STORAGE_KEY = f"{DOMAIN}.force_entities"
AUTOMATIONS_FILE = "automations.yaml"
EVENT_AUTOMATION_RELOADED = "automation_reloaded"
INPUTS = {"on": "force_on_entities", "off": "force_off_entities"}


def unique_id(area_id: str, kind: str) -> str:
    return f"{area_id}_light_force_{kind}"


class ForceEntities:
    """Which rooms have our force switches ({area_id: ["on", "off"]}), and the wiring."""

    def __init__(self, hass: HomeAssistant) -> None:
        self.hass = hass
        self._store: Store[dict] = Store(hass, 1, STORAGE_KEY)
        self.rooms: dict[str, list[str]] = {}
        self.platform = None  # the switch platform, set by switch.py
        self._lock = asyncio.Lock()

    async def async_load(self) -> None:
        self.rooms = ((await self._store.async_load()) or {}).get("rooms", {})

    @callback
    def async_start(self, entry) -> None:
        """Wire once Home Assistant has started, and again after every automation reload."""
        debouncer = Debouncer(self.hass, _LOGGER, cooldown=2, immediate=False, function=self.async_sync)

        @callback
        def _reloaded(_event: Event) -> None:
            debouncer.async_schedule_call()

        @callback
        def _started(_hass: HomeAssistant) -> None:
            debouncer.async_schedule_call()

        entry.async_on_unload(self.hass.bus.async_listen(EVENT_AUTOMATION_RELOADED, _reloaded))
        entry.async_on_unload(async_at_started(self.hass, _started))
        entry.async_on_unload(debouncer.async_shutdown)

    async def async_sync(self) -> None:
        async with self._lock:
            try:
                await self._sync()
            except Exception:  # never take the integration down over this
                _LOGGER.exception("Couldn't add the keep-lights-on force entities to the light automations")

    async def _sync(self) -> None:
        candidates = setup_candidates(self.hass)
        if not candidates:
            return
        # 1. Our switches for every room and kind that needs one.
        new: dict[str, list[str]] = {}
        for area_id, autos in candidates.items():
            for kind in ("on", "off"):
                if any(not a[f"force_{kind}"] for a in autos) and kind not in self.rooms.get(area_id, []):
                    new.setdefault(area_id, []).append(kind)
        if new:
            for area_id, kinds in new.items():
                self.rooms[area_id] = sorted({*self.rooms.get(area_id, []), *kinds})
            self._store.async_delay_save(lambda: {"rooms": self.rooms}, 1)
            if self.platform is None:
                return  # switch platform not set up (shouldn't happen); try on the next reload
            from .switch import ForceSwitch

            await self.platform.async_add_entities(
                [ForceSwitch(self, area_id, kind) for area_id, kinds in new.items() for kind in kinds]
            )
        ent_reg = er.async_get(self.hass)

        def ours(area_id: str, kind: str) -> str | None:
            return ent_reg.async_get_entity_id("switch", DOMAIN, unique_id(area_id, kind))

        # New switches go in their room, so they show on its page.
        for area_id, kinds in new.items():
            for kind in kinds:
                if (eid := ours(area_id, kind)) and (e := ent_reg.async_get(eid)) and e.area_id is None:
                    ent_reg.async_update_entity(eid, area_id=area_id)

        # 2. Add them to the automations.
        changes: dict[str, dict[str, str]] = {}
        names: dict[str, str] = {}
        for area_id, autos in candidates.items():
            for a in autos:
                for kind, key in INPUTS.items():
                    if not a[f"force_{kind}"] and (eid := ours(area_id, kind)):
                        changes.setdefault(str(a["id"]), {})[key] = eid
                        names[str(a["id"])] = a["name"]
        if not changes:
            return
        path = self.hass.config.path(AUTOMATIONS_FILE)
        changed = await self.hass.async_add_executor_job(_edit_automations, path, changes)
        for automation_id in changed:
            await self.hass.services.async_call("automation", "reload", {"id": automation_id}, blocking=True)
        if changed:
            lines = [
                f"- **{names[i]}**: {', '.join(f'`{e}`' for e in changes[i].values())}" for i in changed
            ]
            persistent_notification.async_create(
                self.hass,
                "Added force-on/off entities for **Keep lights on** to these light automations:\n\n"
                + "\n".join(lines),
                title="Overview Extras",
                notification_id=f"{DOMAIN}_force_entities",
            )
            _LOGGER.info("Added force entities to automations %s", changed)


def _edit_automations(path: str, changes: dict[str, dict[str, str]]) -> list[str]:
    """Add entities to automations' blueprint inputs in automations.yaml. Returns the ids changed."""
    try:
        data = load_yaml(path)
    except FileNotFoundError:
        return []
    if not isinstance(data, list):
        return []
    changed = []
    for item in data:
        if not isinstance(item, dict) or (automation_id := str(item.get("id"))) not in changes:
            continue
        use = item.get("use_blueprint")
        if not isinstance(use, dict):
            continue
        inputs = use.get("input")
        if not isinstance(inputs, dict):
            inputs = use["input"] = {}
        touched = False
        for key, entity_id in changes[automation_id].items():
            current = _as_list(inputs.get(key))
            if entity_id not in current:
                inputs[key] = [*current, entity_id]
                touched = True
        if touched:
            changed.append(automation_id)
    if changed:
        # The same dump and atomic write as the automation editor's Save.
        write_utf8_file_atomic(path, dump(data))
    return changed


def area_name(hass: HomeAssistant, area_id: str) -> str:
    area = ar.async_get(hass).async_get_area(area_id)
    return area.name if area else area_id


def title_case(text: str) -> str:
    """'living room' -> 'Living Room': each word capitalised, the rest left as typed."""
    return " ".join(w[:1].upper() + w[1:] for w in text.split(" "))

