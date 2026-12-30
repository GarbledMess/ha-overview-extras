/*
 * Overview Extras for Home Assistant
 *
 * Provides:
 *   - Dashboard strategy  `custom:overview-extras`    (HA's own Overview, auto-updating, plus extras)
 *   - Dashboard strategy  `custom:enhanced-areas`   (standalone fallback: generates everything itself)
 *   - Card                `custom:enhanced-area-card`  (rich room/area card)
 *   - Card                `custom:enhanced-home-summary-card` (whole-home summary strip)
 *
 * No build step, no dependencies. Load as a dashboard resource (type: module).
 */

const VERSION = "0.8.2";

/* ------------------------------------------------------------------------ */
/* Constants                                                                 */
/* ------------------------------------------------------------------------ */

const PRESENCE_CLASSES = ["occupancy", "presence", "motion"];
const OPENING_CLASSES = ["door", "window", "garage_door", "opening"];
const ALERT_CLASSES = ["moisture", "smoke", "gas", "carbon_monoxide", "safety", "problem", "tamper"];
const POWER_FACTORS = { mW: 0.001, W: 1, kW: 1000, MW: 1e6 };

// Domains never shown on generated views (same spirit as the default dashboard).
const HIDDEN_DOMAINS = new Set([
  "automation", "configurator", "device_tracker", "event", "geo_location",
  "persistent_notification", "zone", "tts", "stt", "wake_word", "conversation",
  "assist_satellite", "image", "tag", "ai_task", "notify", "update", "sun",
]);

// How entities are grouped on an area's subview (order matters).
const GROUPS = [
  { key: "lights", title: "Lights", icon: "mdi:lightbulb-group", domains: ["light"] },
  { key: "climate", title: "Climate", icon: "mdi:thermostat", domains: ["climate", "fan", "humidifier", "water_heater"] },
  { key: "covers", title: "Covers", icon: "mdi:window-shutter", domains: ["cover", "valve"] },
  { key: "media", title: "Media", icon: "mdi:play-box-multiple", domains: ["media_player", "remote"] },
  { key: "security", title: "Security", icon: "mdi:shield-home", domains: ["lock", "alarm_control_panel", "camera"] },
  { key: "switches", title: "Switches", icon: "mdi:toggle-switch", domains: ["switch", "input_boolean", "siren"] },
  { key: "cleaning", title: "Cleaning", icon: "mdi:robot-vacuum", domains: ["vacuum", "lawn_mower"] },
  { key: "binary", title: "Status", icon: "mdi:checkbox-marked-circle-outline", domains: ["binary_sensor"] },
  { key: "sensors", title: "Sensors", icon: "mdi:gauge", domains: ["sensor"] },
  { key: "controls", title: "Controls", icon: "mdi:tune-variant", domains: ["input_number", "input_select", "number", "select", "button", "input_button", "scene", "script", "text", "input_text", "input_datetime", "date", "time", "datetime"] },
];

const domainOf = (id) => id.slice(0, id.indexOf("."));
const num = (v) => {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
};
const isUnavail = (s) => !s || s.state === "unavailable" || s.state === "unknown";
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
/** A CSS url() for an inline style: quotes, backslashes and newlines are CSS-escaped (HTML escaping alone
 * doesn't protect a style attribute, since the browser decodes entities before parsing the CSS). Still esc() it. */
const cssUrl = (s) => `url("${String(s ?? "").replace(/["'\\\n\r\f]/g, (c) => `\\${c.charCodeAt(0).toString(16)} `)}")`;

/* ------------------------------------------------------------------------ */
/* Registry helpers                                                          */
/* ------------------------------------------------------------------------ */

const _indexCache = new WeakMap();

/** Map area_id -> [entity_id], respecting device area inheritance. Cached per registry snapshot. */
function areaIndex(hass) {
  const ents = hass.entities || {};
  const devs = hass.devices || {};
  let byDevices = _indexCache.get(ents);
  if (byDevices && byDevices.devs === devs) return byDevices.index;
  const index = new Map();
  for (const e of Object.values(ents)) {
    const areaId = e.area_id || (e.device_id && devs[e.device_id]?.area_id) || null;
    if (!index.has(areaId)) index.set(areaId, []);
    index.get(areaId).push(e.entity_id);
  }
  _indexCache.set(ents, { devs, index });
  return index;
}

/** Entities worth showing (not hidden, not config/diagnostic, not a hidden domain). */
function isVisibleEntity(hass, id, extraHidden = []) {
  const e = hass.entities?.[id];
  if (e && (e.hidden || e.entity_category || e.platform === "overview_extras")) return false;
  if (HIDDEN_DOMAINS.has(domainOf(id))) return false;
  if (extraHidden.includes(id)) return false;
  return true;
}

function entitiesForArea(hass, areaId, exclude = []) {
  return (areaIndex(hass).get(areaId) || []).filter((id) => isVisibleEntity(hass, id, exclude));
}

function sortedFloors(hass) {
  return Object.values(hass.floors || {}).sort(
    (a, b) => (a.level ?? 0) - (b.level ?? 0) || a.name.localeCompare(b.name)
  );
}

function sortedAreas(hass, order = []) {
  const rank = (id) => {
    const i = order.indexOf(id);
    return i === -1 ? Infinity : i;
  };
  return Object.values(hass.areas || {}).sort(
    (a, b) => rank(a.area_id) - rank(b.area_id) || a.name.localeCompare(b.name)
  );
}

const friendly = (hass, id) => hass.states[id]?.attributes?.friendly_name || id;

/* ------------------------------------------------------------------------ */
/* Summary computation (shared by area + home cards)                         */
/* ------------------------------------------------------------------------ */

function avgSensor(hass, ids, deviceClass, preferred, excluded = []) {
  if (preferred && !isUnavail(hass.states[preferred])) {
    const s = hass.states[preferred];
    return { value: num(s.state), unit: s.attributes.unit_of_measurement || "", entity: preferred };
  }
  const vals = [];
  let unit = "";
  let entity = null;
  for (const id of ids) {
    if (domainOf(id) !== "sensor") continue;
    const s = hass.states[id];
    if (isUnavail(s) || s.attributes.device_class !== deviceClass || excluded.includes(id)) continue;
    const v = num(s.state);
    if (v === null) continue;
    vals.push(v);
    unit ||= s.attributes.unit_of_measurement || "";
    entity = vals.length === 1 ? id : null;
  }
  if (!vals.length) return null;
  return { value: vals.reduce((a, b) => a + b, 0) / vals.length, unit, entity };
}

function summarize(hass, ids, opts = {}) {
  const powerExclude = new Set(opts.power_exclude || []);
  // Per-room source choices from the integration's "Room sources" screen.
  const ex = opts.sources_excluded || {};
  const skip = (cat, id) => ex[cat]?.includes(id);
  const out = {
    lights: { on: [], total: 0 },
    presence: { sensors: [], occupied: false, since: null },
    power: { value: 0, sensors: [] },
    openings: [],
    covers: [],
    media: [],
    climate: [],
    fans: [],
    unlocked: [],
    alerts: [],
    lowBattery: [],
  };

  for (const id of ids) {
    const s = hass.states[id];
    if (!s) continue;
    const d = domainOf(id);
    const dc = s.attributes.device_class;

    switch (d) {
      case "light":
        if (s.state === "unavailable" || skip("lights", id)) break;
        out.lights.total++;
        if (s.state === "on") out.lights.on.push(id);
        break;
      case "binary_sensor":
        if (PRESENCE_CLASSES.includes(dc)) {
          if (skip("presence", id)) break;
          out.presence.sensors.push(id);
          if (s.state === "on") out.presence.occupied = true;
          const t = Date.parse(s.last_changed);
          if (s.state !== "unavailable" && (!out.presence.since || t > out.presence.since)) out.presence.since = t;
        } else if (OPENING_CLASSES.includes(dc) && s.state === "on") out.openings.push(id);
        else if (ALERT_CLASSES.includes(dc) && s.state === "on") out.alerts.push(id);
        else if (dc === "battery" && s.state === "on") out.lowBattery.push(id);
        break;
      case "sensor": {
        if (dc === "power" && !powerExclude.has(id) && !skip("power", id) && !isUnavail(s)) {
          const f = POWER_FACTORS[s.attributes.unit_of_measurement];
          const v = num(s.state);
          if (f && v !== null) {
            out.power.value += v * f;
            out.power.sensors.push(id);
          }
        } else if (dc === "battery" && s.attributes.unit_of_measurement === "%") {
          const v = num(s.state);
          if (v !== null && v <= (opts.battery_threshold ?? 20)) out.lowBattery.push(id);
        }
        break;
      }
      case "cover":
        if (["open", "opening"].includes(s.state) && dc !== "damper") out.covers.push(id);
        break;
      case "media_player":
        if (s.state === "playing") out.media.push(id);
        break;
      case "climate":
        if (s.state !== "off" && !isUnavail(s)) out.climate.push(id);
        break;
      case "fan":
        if (s.state === "on") out.fans.push(id);
        break;
      case "lock":
        if (["unlocked", "open", "opening", "unlocking"].includes(s.state)) out.unlocked.push(id);
        break;
    }
  }
  return out;
}

function fmtPower(w) {
  const a = Math.abs(w);
  if (a >= 1000) return `${(w / 1000).toFixed(a >= 10000 ? 1 : 2)} kW`;
  return `${Math.round(w)} W`;
}

function fmtAgo(ts) {
  if (!ts) return "";
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function fmtNum(v, digits = 1) {
  return v === null || v === undefined ? "" : Number(v).toFixed(digits).replace(/\.0+$/, "");
}

/* ------------------------------------------------------------------------ */
/* Actions                                                                   */
/* ------------------------------------------------------------------------ */

function fire(node, type, detail) {
  node.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
}
function moreInfo(node, entityId) {
  if (entityId) fire(node, "hass-more-info", { entityId });
}
function navigate(path) {
  history.pushState(null, "", path);
  window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
}

/* ------------------------------------------------------------------------ */
/* Quick presence labels (LD2410 Tuner)                                      */
/* ------------------------------------------------------------------------ */
/*
 * If LD2410 Tuner (1.47+) is installed, rooms with its radars can be labelled Present or
 * Empty for the next few minutes (positive durations) or the last few (negative ones).
 * The controls sit at the top of each such room's page; room cards are left as they are. Without the tuner, with an
 * older tuner, or for a user the tuner doesn't allow (its setting), nothing is shown.
 */

const QL_FUTURE = [
  [60, "1m"],
  [120, "2m"],
  [300, "5m"],
  [600, "10m"],
  [900, "15m"],
  [1800, "30m"],
  [3600, "1h"],
];
// Negative: the last few minutes. Listed furthest back first, so the list reads as a timeline.
const QL_PAST = QL_FUTURE.map(([s, t]) => [-s, `−${t}`]).reverse();
const QL_DEFAULT = 300;
const QL_STORE = "overview-extras-quick-label-seconds";
const QL_TTL = 30000; // how long a fetched room list is reused

const quickLabels = {
  _data: null, // {areaId: {name, active: {state, ends}}} or null when unavailable
  past: false, // whether the tuner accepts negative durations
  _at: 0,
  _loading: null,
  _listeners: new Set(),

  /** Usable areas, or null when the tuner isn't there or doesn't let this user label. */
  async load(hass, force = false) {
    if (!hass?.user || typeof hass.callWS !== "function") return null;
    if (!force && this._at && Date.now() - this._at < QL_TTL) return this._data;
    this._loading ??= (async () => {
      let data = null;
      try {
        const r = await hass.callWS({ type: "ld2410_tuner/quick_label_areas" });
        if (r && typeof r.areas === "object") {
          data = {};
          for (const [id, a] of Object.entries(r.areas)) data[id] = { name: a.name, active: this._active(a.active) };
          this.past = r.past === true;
        }
      } catch (e) {
        data = null; // not installed, not loaded yet, older version, or this user isn't allowed
      }
      this._data = data;
      this._at = Date.now();
      this._loading = null;
      this._notify();
      return data;
    })();
    return this._loading;
  },
  /** The cached entry for an area (no fetch). */
  get(areaId) {
    return this._data?.[areaId] || null;
  },
  /** Server times are turned into this browser's clock via `remaining`, so clock skew doesn't matter. */
  _active(a) {
    if (!a || !(a.remaining > 0)) return null;
    return { state: a.state, ends: Date.now() + a.remaining * 1000 };
  },
  running(areaId) {
    const entry = this.get(areaId);
    if (entry?.active && entry.active.ends <= Date.now()) entry.active = null;
    return entry?.active || null;
  },
  async label(hass, areaId, state, seconds) {
    const r = await hass.callWS({ type: "ld2410_tuner/quick_label_area", area_id: areaId, state, seconds });
    if (this._data?.[areaId]) this._data[areaId].active = this._active(r?.active);
    this._notify();
    return r;
  },
  durations() {
    return this.past ? [...QL_PAST, ...QL_FUTURE] : QL_FUTURE;
  },
  seconds() {
    try {
      const v = Number(localStorage.getItem(QL_STORE));
      if (this.durations().some(([s]) => s === v)) return v;
    } catch (e) {
      /* storage blocked */
    }
    return QL_DEFAULT;
  },
  setSeconds(v) {
    try {
      localStorage.setItem(QL_STORE, String(v));
    } catch (e) {
      /* storage blocked */
    }
    this._notify();
  },
  subscribe(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  },
  _notify() {
    for (const fn of this._listeners) fn();
  },
};

function fmtLeft(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  if (s >= 3600) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  if (s >= 60) return `${Math.ceil(s / 60)}m`;
  return `${s}s`;
}

const qlText = (secs) => quickLabels.durations().find(([s]) => s === secs)?.[1] || `${secs}s`;
const QL_NAMES = { present: "present", not_present: "empty" };

const QL_CSS = `
  .ql { display: flex; align-items: center; gap: 6px; min-width: 0; }
  .ql select, .ql button {
    box-sizing: border-box; height: 32px; border-radius: 16px; font-family: inherit;
    font-size: var(--ha-font-size-s, 12px); font-weight: var(--ha-font-weight-medium, 500);
    color: var(--primary-text-color); -webkit-tap-highlight-color: transparent; cursor: pointer;
  }
  .ql select {
    flex: none; padding: 0 6px; border: 1px solid var(--divider-color, #e0e0e0);
    background: var(--ha-card-background, var(--card-background-color, #fff));
  }
  .ql button {
    flex: 1 1 0; min-width: 0; display: inline-flex; align-items: center; justify-content: center; gap: 4px;
    padding: 0 8px; border: none; white-space: nowrap; overflow: hidden;
    --c: var(--ea-neutral-color);
    background: color-mix(in srgb, var(--c) 14%, transparent);
  }
  .ql button span { overflow: hidden; text-overflow: ellipsis; }
  .ql button ha-icon { --mdc-icon-size: 16px; color: var(--c); flex: none; }
  .ql button[data-ql="present"] { --c: var(--ea-presence-color); }
  .ql button[data-ql="not_present"] { --c: var(--ea-neutral-color); }
  .ql button.active { background: color-mix(in srgb, var(--c) 45%, transparent); box-shadow: inset 0 0 0 2px var(--c); }
  .ql button:disabled { opacity: 0.5; cursor: default; }
  .ql select:focus-visible, .ql button:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 1px; }
`;

/** The controls: duration picker and Present / Empty buttons. */
function quickLabelHtml(areaId, areaName) {
  const run = quickLabels.running(areaId);
  const secs = quickLabels.seconds();
  const opts = quickLabels
    .durations()
    .map(([s, t]) => `<option value="${s}"${s === secs ? " selected" : ""}>${t}</option>`)
    .join("");
  const btn = (state, icon, text) => {
    // A positive duration on the running label's button stops it; a negative one labels the past.
    const on = run?.state === state;
    const stops = on && secs > 0;
    const title = stops
      ? `${areaName}: labelled ${QL_NAMES[state]} for another ${fmtLeft(run.ends - Date.now())}. Tap to stop.`
      : secs < 0
        ? `Label ${areaName} ${QL_NAMES[state]} for the last ${qlText(-secs)} (LD2410 Tuner)`
        : `Label ${areaName} ${QL_NAMES[state]} for the next ${qlText(secs)} (LD2410 Tuner)`;
    return `<button type="button" data-ql="${state}" class="${on ? "active" : ""}" title="${esc(title)}" aria-label="${esc(title)}" aria-pressed="${on}"><ha-icon icon="${icon}"></ha-icon><span>${esc(on ? `${text} · ${fmtLeft(run.ends - Date.now())}` : text)}</span></button>`;
  };
  return `<div class="ql" role="group" aria-label="${esc(`Label ${areaName} for LD2410 Tuner`)}">
    <select data-ql-seconds title="How long: negative labels the last few minutes" aria-label="How long to label for (negative: the last few minutes)">${opts}</select>
    ${btn("present", "mdi:home-account", "Present")}${btn("not_present", "mdi:home-outline", "Empty")}
  </div>`;
}

/**
 * Wires a card to the quick-label controls. `host` provides: _hass, _qlArea(), _qlRender().
 */
class QuickLabelController {
  constructor(host) {
    this.host = host;
    this.busy = false;
  }
  connect() {
    this.unsub = quickLabels.subscribe(() => this.host._qlRender());
    this.timer = setInterval(() => {
      const area = this.host._qlArea();
      if (area && quickLabels.get(area)?.active) {
        quickLabels.running(area); // drops it once it has ended
        this.host._qlRender();
      }
    }, 5000);
  }
  disconnect() {
    this.unsub?.();
    clearInterval(this.timer);
  }
  /** True when the event came from the controls (and was handled). */
  handle(ev) {
    const path = ev.composedPath();
    if (!path.some((n) => n.classList?.contains("ql"))) return false;
    ev.stopPropagation();
    if (ev.type === "change") {
      const sel = path.find((n) => n.dataset?.qlSeconds !== undefined);
      if (sel) {
        sel.blur(); // lets the controls re-render with the new duration
        quickLabels.setSeconds(Number(sel.value));
      }
      return true;
    }
    if (ev.type !== "click") return true;
    const btn = path.find((n) => n.dataset?.ql);
    if (btn) this._press(btn.dataset.ql);
    return true;
  }
  async _press(state) {
    const hass = this.host._hass;
    const area = this.host._qlArea();
    if (this.busy || !area) return;
    const secs = quickLabels.seconds();
    const run = quickLabels.running(area);
    const next = run?.state === state && secs > 0 ? "cancel" : state;
    this.busy = true;
    try {
      await quickLabels.label(hass, area, next, secs);
      if (secs < 0 && next !== "cancel") {
        const name = hass.areas?.[area]?.name || quickLabels.get(area)?.name || area;
        fire(this.host, "hass-notification", { message: `${name} labelled ${QL_NAMES[state]} for the last ${qlText(-secs)}` });
      }
    } catch (e) {
      fire(this.host, "hass-notification", { message: `Couldn't label the room: ${e?.message || e?.code || e}` });
      quickLabels.load(hass, true);
    } finally {
      this.busy = false;
    }
  }
}

/* ------------------------------------------------------------------------ */
/* Keep lights on                                                            */
/* ------------------------------------------------------------------------ */
/*
 * Rooms run by the Unified light blueprint get a "Keep lights on" control: it turns the
 * room's force-on entities on, and the integration turns them back off when the time is up
 * (automations without one get input_boolean helpers, added for them by an admin's browser).
 * The blueprint does the holding (lights on, no automatic offs). LD2410 Tuner is never
 * told: a held light says nothing about presence.
 */

const KO_DURATIONS = [
  [15, "15m"],
  [30, "30m"],
  [60, "1h"],
  [120, "2h"],
  [180, "3h"],
  [240, "4h"],
  [480, "8h"],
];
const KO_DEFAULT = 60;
const KO_STORE = "overview-extras-keep-on-minutes";

const keepOn = {
  _rooms: null, // {areaId: {entities, ends}} or null when unavailable
  _setup: {}, // admins: {areaId: [automation]} for light automations still needing force helpers
  _tried: new Set(), // automation ids already attempted on this page, so a failure never loops
  _at: 0,
  _loading: null,
  _listeners: new Set(),

  async load(hass, force = false) {
    if (!hass?.user || typeof hass.callWS !== "function") return null;
    if (!force && this._at && Date.now() - this._at < QL_TTL) return this._rooms;
    this._loading ??= (async () => {
      let rooms = null;
      try {
        const r = await hass.callWS({ type: "overview_extras/keep_on_rooms" });
        if (r && typeof r.rooms === "object") rooms = r.rooms;
        this._setup = (r && r.setup) || {};
        if (Object.keys(this._setup).length) setTimeout(() => this.autoSetup(hass));
      } catch (e) {
        rooms = null; // older integration, or used as a plain resource
      }
      this._rooms = rooms;
      this._at = Date.now();
      this._loading = null;
      this._notify();
      return rooms;
    })();
    return this._loading;
  },
  get(areaId) {
    return this._rooms?.[areaId] || null;
  },
  /**
   * Give each Unified light automation real force-on and force-off helpers, with no button: an
   * admin's browser does it as soon as it loads. Creates input_boolean.<room>_light_force_on /
   * _force_off ("Office Light Force On"), puts them in the room, and saves the automation with
   * them through the automation editor's own API, swapping out the switches 0.8.1 made. Helpers
   * that already have those names are reused, so a room's automations share one pair.
   */
  async autoSetup(hass) {
    if (this._settingUp || !hass?.user?.is_admin) return;
    const todo = Object.entries(this._setup || {});
    this._setup = {};
    if (!todo.length) return;
    this._settingUp = true;
    let wrote = false;
    // Labels "Lights" and "Overview", and the Helpers page category "Lights". Existing ones with a
    // matching name (any case; "Light"/"Lighting" count as Lights) are used before new ones are made.
    let tags;
    const findOrMake = async (list, names, make) => {
      const want = names.map((n) => n.toLowerCase());
      const hit = list.find((x) => want.includes(String(x.name).trim().toLowerCase()));
      return hit || (await make());
    };
    const getTags = async () => {
      if (tags) return tags;
      const labels = await hass.callWS({ type: "config/label_registry/list" });
      const cats = await hass.callWS({ type: "config/category_registry/list", scope: "helpers" });
      const lights = await findOrMake(labels, ["Lights", "Light", "Lighting"], () =>
        hass.callWS({ type: "config/label_registry/create", name: "Lights", icon: "mdi:lightbulb-group" })
      );
      const overview = await findOrMake(labels, ["Overview", "Overview Extras"], () =>
        hass.callWS({ type: "config/label_registry/create", name: "Overview", icon: "mdi:view-dashboard" })
      );
      const category = await findOrMake(cats, ["Lights", "Light", "Lighting"], () =>
        hass.callWS({ type: "config/category_registry/create", scope: "helpers", name: "Lights", icon: "mdi:lightbulb-group" })
      );
      return (tags = { labels: [lights.label_id, overview.label_id], category: category.category_id });
    };
    const put = async (entityId, areaId) => {
      let t = null;
      try {
        t = await getTags();
      } catch (err) {
        console.warn("[overview-extras] couldn't find or add the Lights / Overview labels", err);
      }
      // A new helper's entity appears a moment after it's created.
      for (let i = 0; i < 10; i++) {
        try {
          const e = await hass.callWS({ type: "config/entity_registry/get", entity_id: entityId });
          const update = {};
          if (!e.area_id) update.area_id = areaId;
          if (t) {
            const labels = [...new Set([...(e.labels || []), ...t.labels])];
            if (labels.length !== (e.labels || []).length) update.labels = labels;
            if (!e.categories?.helpers) update.categories = { helpers: t.category };
          }
          if (Object.keys(update).length) await hass.callWS({ type: "config/entity_registry/update", entity_id: entityId, ...update });
          return;
        } catch (err) {
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    };
    try {
      for (const [areaId, autos] of todo) {
        const name = hass.areas?.[areaId]?.name;
        if (!name) continue;
        const made = {};
        const helper = async (kind) => {
          if (made[kind]) return made[kind];
          let id = `input_boolean.${slug(name)}_light_force_${kind}`;
          if (!hass.states[id]) {
            const item = await hass.callWS({ type: "input_boolean/create", name: `${titleCase(name)} Light Force ${kind === "on" ? "On" : "Off"}`, icon: kind === "on" ? "mdi:lightbulb-on" : "mdi:lightbulb-off" });
            id = `input_boolean.${item.id}`;
          }
          await put(id, areaId);
          return (made[kind] = id);
        };
        for (const a of autos) {
          if (this._tried.has(a.id)) continue;
          this._tried.add(a.id);
          try {
            const claim = await hass.callWS({ type: "overview_extras/keep_on_claim", automation_id: a.id });
            if (!claim?.ok) continue; // another browser is on it
            const forceOn = a.force_on ? null : await helper("on");
            const forceOff = a.force_off ? null : await helper("off");
            const path = `config/automation/config/${encodeURIComponent(a.id)}`;
            const cfg = await hass.callApi("GET", path);
            const input = { ...(cfg.use_blueprint?.input || {}) };
            const list = (v) => (Array.isArray(v) ? v : v ? [v] : []);
            const set = (key, add) => {
              const ids = list(input[key]).filter((e) => !(a.replace || []).includes(e));
              if (add && !ids.includes(add)) ids.push(add);
              input[key] = ids;
            };
            set("force_on_entities", forceOn);
            set("force_off_entities", forceOff);
            await hass.callApi("POST", path, { ...cfg, use_blueprint: { ...cfg.use_blueprint, input } });
            wrote = true;
            console.info(`[overview-extras] keep lights on: ${a.name} now uses ${[forceOn, forceOff].filter(Boolean).join(" and ") || "its own helpers"}`);
          } catch (e) {
            // One automation that won't save (e.g. an invalid config) mustn't stop the others.
            console.warn(`[overview-extras] couldn't add the keep-lights-on helpers to ${a.name}`, e);
          }
        }
      }
    } catch (e) {
      console.warn("[overview-extras] couldn't add the keep-lights-on helpers", e);
    } finally {
      this._settingUp = false;
      // The automations reload after each write; ask again once they have.
      if (wrote) setTimeout(() => this.load(hass, true), 1500);
    }
  },
  /** Whether any of the room's force-on entities is on (a timed hold, a tag, the dashboard...). */
  isOn(hass, areaId) {
    return !!this.get(areaId)?.entities?.some((e) => hass?.states?.[e]?.state === "on");
  },
  /** When a timed hold ends, or null (none, or held on with no end, e.g. by a Force-On tag). */
  ends(hass, areaId) {
    const t = Date.parse(this.get(areaId)?.ends || "");
    return this.isOn(hass, areaId) && Number.isFinite(t) && t > Date.now() ? t : null;
  },
  minutes() {
    try {
      const v = Number(localStorage.getItem(KO_STORE));
      if (KO_DURATIONS.some(([m]) => m === v)) return v;
    } catch (e) {
      /* storage blocked */
    }
    return KO_DEFAULT;
  },
  setMinutes(v) {
    try {
      localStorage.setItem(KO_STORE, String(v));
    } catch (e) {
      /* storage blocked */
    }
    this._notify();
  },
  subscribe(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  },
  _notify() {
    for (const fn of this._listeners) fn();
  },
};

const KO_CSS =
  QL_CSS.replaceAll(".ql", ".ko") +
  `
  .ko button { --c: var(--ea-light-color); }
`;

/** The controls: duration picker and a Keep lights on button (tap again to stop). */
function keepOnHtml(hass, areaId, areaName) {
  const on = keepOn.isOn(hass, areaId);
  const ends = keepOn.ends(hass, areaId);
  const mins = keepOn.minutes();
  const text = KO_DURATIONS.find(([m]) => m === mins)?.[1] || `${mins}m`;
  const opts = KO_DURATIONS.map(([m, t]) => `<option value="${m}"${m === mins ? " selected" : ""}>${t}</option>`).join("");
  const title = ends
    ? `${areaName}: lights kept on for another ${fmtLeft(ends - Date.now())}. Tap to stop.`
    : on
      ? `${areaName}: lights forced on. Tap to stop.`
      : `Keep the lights in ${areaName} on for the next ${text}`;
  const label = ends ? `Lights on · ${fmtLeft(ends - Date.now())}` : on ? "Lights forced on" : "Keep lights on";
  return `<div class="ko" role="group" aria-label="${esc(`Keep the lights in ${areaName} on`)}">
    <select data-ko-minutes title="How long to keep the lights on" aria-label="How long to keep the lights on">${opts}</select>
    <button type="button" data-ko class="${on ? "active" : ""}" title="${esc(title)}" aria-label="${esc(title)}" aria-pressed="${on}"><ha-icon icon="${on ? "mdi:lightbulb-on" : "mdi:lightbulb-on-outline"}"></ha-icon><span>${esc(label)}</span></button>
  </div>`;
}

/** Wires a card to the keep-on controls. `host` provides: _hass, _koArea(), _koRender(). */
class KeepOnController {
  constructor(host) {
    this.host = host;
    this.busy = false;
  }
  connect() {
    this.unsub = keepOn.subscribe(() => this.host._koRender());
    // The time left counts down between state changes.
    this.timer = setInterval(() => {
      const area = this.host._koArea();
      if (area && keepOn.isOn(this.host._hass, area)) this.host._koRender();
    }, 15000);
  }
  disconnect() {
    this.unsub?.();
    clearInterval(this.timer);
  }
  handle(ev) {
    const path = ev.composedPath();
    if (!path.some((n) => n.classList?.contains("ko"))) return false;
    ev.stopPropagation();
    if (ev.type === "change") {
      const sel = path.find((n) => n.dataset?.koMinutes !== undefined);
      if (sel) {
        sel.blur();
        keepOn.setMinutes(Number(sel.value));
      }
      return true;
    }
    if (ev.type === "click" && path.some((n) => n.dataset?.ko !== undefined)) this._press();
    return true;
  }
  async _press() {
    const hass = this.host._hass;
    const area = this.host._koArea();
    if (this.busy || !area) return;
    const minutes = keepOn.isOn(hass, area) ? 0 : keepOn.minutes();
    this.busy = true;
    try {
      await hass.callService("overview_extras", "keep_lights_on", { area_id: area, minutes });
    } catch (e) {
      fire(this.host, "hass-notification", { message: `Couldn't keep the lights on: ${e?.message || e?.code || e}` });
    } finally {
      this.busy = false;
      keepOn.load(hass, true); // picks up the new end time
    }
  }
}

/** "living room" -> "Living Room": each word capitalised, the rest left as typed. */
function titleCase(text) {
  return String(text).replace(/(^|\s)(\S)/g, (m, sp, c) => sp + c.toUpperCase());
}

/** Like Home Assistant's slugify for plain names: "Living Room" -> "living_room". */
function slug(text) {
  return String(text)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/* ------------------------------------------------------------------------ */
/* Shared styles                                                             */
/* ------------------------------------------------------------------------ */

// Colours come from HA's own state colour tokens (so themes apply), with HA's palette as fallback.
/** Colours of the extras, shared by the room cards, the room strip and the floor badges. */
const EA_COLORS = {
  light: "var(--state-light-active-color, var(--amber-color, #ffc107))",
  presence: "var(--state-binary_sensor-occupancy-on-color, var(--state-binary_sensor-active-color, var(--amber-color, #ffc107)))",
  power: "var(--energy-grid-consumption-color, var(--blue-color, #2196f3))",
  opening: "var(--state-binary_sensor-opening-on-color, var(--state-binary_sensor-active-color, var(--amber-color, #ffc107)))",
  lock: "var(--state-lock-unlocked-color, var(--red-color, #f44336))",
  media: "var(--state-media_player-active-color, var(--light-blue-color, #03a9f4))",
  heat: "var(--state-climate-heat-color, var(--deep-orange-color, #ff6f22))",
  cool: "var(--state-climate-cool-color, var(--blue-color, #2196f3))",
  fan: "var(--state-fan-active-color, var(--cyan-color, #00bcd4))",
  cover: "var(--state-cover-active-color, var(--purple-color, #926bc7))",
  alert: "var(--error-color, #db4437)",
  battery: "var(--state-sensor-battery-low-color, var(--red-color, #f44336))",
  neutral: "var(--state-icon-color, var(--secondary-text-color))",
};

const VARS_CSS = `
  :host {
${Object.entries(EA_COLORS).map(([k, v]) => `    --ea-${k}-color: ${v};`).join("\n")}
    display: block;
  }
`;

// Maps chip/badge kinds to a colour.
const KIND_CSS = `
  [data-kind] { --chip-color: var(--ea-neutral-color); }
  [data-kind="lights"].on { --chip-color: var(--ea-light-color); }
  [data-kind="presence"].on { --chip-color: var(--ea-presence-color); }
  [data-kind="power"] { --chip-color: var(--ea-power-color); }
  [data-kind="openings"] { --chip-color: var(--ea-opening-color); }
  [data-kind="locks"] { --chip-color: var(--ea-lock-color); }
  [data-kind="media"] { --chip-color: var(--ea-media-color); }
  [data-kind="climate"].heat { --chip-color: var(--ea-heat-color); }
  [data-kind="climate"].cool { --chip-color: var(--ea-cool-color); }
  [data-kind="fans"] { --chip-color: var(--ea-fan-color); }
  [data-kind="covers"] { --chip-color: var(--ea-cover-color); }
  [data-kind="alerts"] { --chip-color: var(--ea-alert-color); }
  [data-kind="battery"] { --chip-color: var(--ea-battery-color); }
`;

// Same look as HA's entity badges (Overview header badges).
const CHIP_CSS = `
  ${KIND_CSS}
  .chips { display: flex; flex-wrap: wrap; gap: 8px; }
  .chip {
    display: inline-flex; align-items: center; gap: 6px; box-sizing: border-box;
    height: 36px; padding: 0 12px 0 8px; border-radius: 18px; max-width: 100%;
    background: var(--ha-card-background, var(--card-background-color, #fff));
    border: var(--ha-card-border-width, 1px) solid var(--ha-card-border-color, var(--divider-color, #e0e0e0));
    box-shadow: var(--ha-card-box-shadow, none);
    color: var(--primary-text-color); font-family: inherit;
    font-size: var(--ha-font-size-s, 12px); font-weight: var(--ha-font-weight-medium, 500);
    line-height: 1; letter-spacing: 0.1px; white-space: nowrap; cursor: pointer;
    -webkit-tap-highlight-color: transparent;
  }
  .chip:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 2px; }
  .chip ha-icon { --mdc-icon-size: 18px; color: var(--chip-color); flex: none; }
  .chip span { overflow: hidden; text-overflow: ellipsis; }
  .chip.off span { color: var(--secondary-text-color); }
  .chip[data-kind="alerts"] { border-color: var(--ea-alert-color); }
`;

const OPENING_ICONS = { door: "mdi:door-open", window: "mdi:window-open", garage_door: "mdi:garage-open", opening: "mdi:square-outline" };
const ALERT_ICONS = { moisture: "mdi:water-alert", smoke: "mdi:smoke-detector-variant-alert", gas: "mdi:alert-decagram", carbon_monoxide: "mdi:molecule-co", safety: "mdi:alert-circle", problem: "mdi:alert-circle", tamper: "mdi:shield-alert" };

/** Build the chip list from a summary. Returns [{kind, state, icon, text, action, title}] */
function buildChips(hass, sum, cfg, { home = false } = {}) {
  const chips = [];
  const show = (k) => cfg[`show_${k}`] !== false;
  const one = (list) => (list.length === 1 ? list[0] : null);
  const names = (list) => list.map((id) => friendly(hass, id)).join(", ");
  const dc = (id) => hass.states[id]?.attributes?.device_class;

  if (show("lights") && sum.lights.total) {
    const on = sum.lights.on.length;
    chips.push({
      kind: "lights",
      state: on ? "on" : "off",
      icon: on ? "mdi:lightbulb" : "mdi:lightbulb-off",
      text: on ? (home ? `${on} on` : sum.lights.total > 1 ? `${on}/${sum.lights.total} on` : "On") : "Off",
      action: { type: "lights" },
      title: on ? `Lights on: ${names(sum.lights.on)}. Tap to turn off.` : "Lights off",
    });
  }
  if (show("presence") && sum.presence.sensors.length && !home) {
    const occ = sum.presence.occupied;
    chips.push({
      kind: "presence",
      state: occ ? "on" : "off",
      icon: occ ? "mdi:home-account" : "mdi:home-outline",
      text: occ ? "Occupied" : `Clear${sum.presence.since ? " · " + fmtAgo(sum.presence.since) : ""}`,
      action: { type: "more-info", entity: one(sum.presence.sensors) },
      title: names(sum.presence.sensors),
    });
  }
  if (show("power") && sum.power.sensors.length) {
    chips.push({
      kind: "power",
      icon: "mdi:flash",
      text: fmtPower(sum.power.value),
      action: { type: "more-info", entity: one(sum.power.sensors) },
      title: `Sum of ${sum.power.sensors.length} power sensor(s): ${names(sum.power.sensors)}`,
    });
  }
  if (show("climate") && !home) {
    for (const id of sum.climate.slice(0, 1)) {
      const a = hass.states[id].attributes;
      const act = a.hvac_action;
      const state = act === "heating" || act === "preheating" ? "heat" : act === "cooling" ? "cool" : act === "drying" ? "cool" : "idle";
      const icon = state === "heat" ? "mdi:fire" : state === "cool" ? (act === "drying" ? "mdi:water-percent" : "mdi:snowflake") : "mdi:thermostat";
      const target = a.temperature ?? (a.target_temp_low != null ? `${a.target_temp_low}–${a.target_temp_high}` : null);
      chips.push({
        kind: "climate",
        state,
        icon,
        text: target != null ? `${target}°` : hass.states[id].state,
        action: { type: "more-info", entity: id },
        title: `${friendly(hass, id)}: ${act || hass.states[id].state}`,
      });
    }
  }
  if (show("openings") && sum.openings.length) {
    chips.push({
      kind: "openings",
      icon: OPENING_ICONS[dc(sum.openings[0])] || "mdi:door-open",
      text: home || sum.openings.length > 1 ? `${sum.openings.length} open` : shortName(hass, sum.openings[0], cfg._areaName),
      count: sum.openings.length,
      action: { type: "more-info", entity: one(sum.openings) },
      title: `Open: ${names(sum.openings)}`,
    });
  }
  if (show("covers") && sum.covers.length) {
    chips.push({
      kind: "covers",
      icon: "mdi:window-shutter-open",
      text: `${sum.covers.length} open`,
      count: sum.covers.length,
      action: { type: "more-info", entity: one(sum.covers) },
      title: `Open: ${names(sum.covers)}`,
    });
  }
  if (show("locks") && sum.unlocked.length) {
    chips.push({
      kind: "locks",
      icon: "mdi:lock-open-variant",
      text: sum.unlocked.length === 1 ? "Unlocked" : `${sum.unlocked.length} unlocked`,
      count: sum.unlocked.length,
      action: { type: "more-info", entity: one(sum.unlocked) },
      title: `Unlocked: ${names(sum.unlocked)}`,
    });
  }
  if (show("fans") && sum.fans.length) {
    chips.push({
      kind: "fans",
      icon: "mdi:fan",
      text: sum.fans.length === 1 ? "Fan on" : `${sum.fans.length} fans`,
      count: sum.fans.length,
      action: { type: "more-info", entity: one(sum.fans) },
      title: names(sum.fans),
    });
  }
  if (show("media") && sum.media.length) {
    const a = hass.states[sum.media[0]].attributes;
    chips.push({
      kind: "media",
      icon: "mdi:play",
      text: home ? `${sum.media.length} playing` : a.media_title ? `${a.media_title}${a.media_artist ? " · " + a.media_artist : ""}` : "Playing",
      action: { type: "more-info", entity: sum.media[0] },
      title: `Playing: ${names(sum.media)}`,
    });
  }
  if (show("alerts") && sum.alerts.length) {
    chips.push({
      kind: "alerts",
      icon: ALERT_ICONS[dc(sum.alerts[0])] || "mdi:alert-circle",
      text: sum.alerts.length === 1 ? shortName(hass, sum.alerts[0], cfg._areaName) : `${sum.alerts.length} alerts`,
      count: sum.alerts.length,
      action: { type: "more-info", entity: one(sum.alerts) },
      title: names(sum.alerts),
    });
  }
  if (show("battery") && sum.lowBattery.length) {
    chips.push({
      kind: "battery",
      icon: "mdi:battery-alert",
      text: sum.lowBattery.length === 1 ? "Low battery" : `${sum.lowBattery.length} low batteries`,
      count: sum.lowBattery.length,
      action: { type: "more-info", entity: one(sum.lowBattery) },
      title: `Low battery: ${names(sum.lowBattery)}`,
    });
  }
  return chips;
}

/** Strip the area name from an entity's friendly name ("Kitchen Window" -> "Window"). */
function shortName(hass, id, areaName) {
  let n = friendly(hass, id);
  if (areaName && n.toLowerCase().startsWith(areaName.toLowerCase() + " ")) n = n.slice(areaName.length + 1);
  return n.length > 18 ? n.slice(0, 17) + "…" : n;
}

function chipsHtml(chips, cls = "chip", label = (c) => c.text) {
  return chips
    .map((c, i) => {
      const text = label(c);
      return `<button class="${cls} ${c.state || ""}" data-kind="${c.kind}" data-chip="${i}" title="${esc(c.title)}" aria-label="${esc(c.title)}"><ha-icon icon="${c.icon}"></ha-icon>${text ? `<span>${esc(text)}</span>` : ""}</button>`;
    })
    .join("");
}

/** A string that changes whenever anything the card displays changes. */
function signature(hass, ids) {
  let sig = "";
  for (const id of ids) {
    const s = hass.states[id];
    if (!s) continue;
    sig += id + s.state + s.last_changed;
    const d = domainOf(id);
    if (d === "media_player") sig += s.attributes.media_title + s.attributes.media_artist;
    else if (d === "climate") sig += s.attributes.hvac_action + s.attributes.temperature + s.attributes.current_temperature;
  }
  return sig;
}


/* ------------------------------------------------------------------------ */
/* Creating the built-in area card                                          */
/* ------------------------------------------------------------------------ */

/**
 * Build HA's own area card. `hui-card` is HA's generic card host (used by every sections
 * view, so it's defined on the built-in Overview); it lazy-loads the real card itself.
 * `window.loadCardHelpers` only exists once a regular dashboard has been opened.
 */
async function createNativeCard(config) {
  const viaHuiCard = () => {
    const el = document.createElement("hui-card");
    el.config = config;
    return el;
  };
  if (customElements.get("hui-card")) return viaHuiCard();
  try {
    if (window.loadCardHelpers) {
      const helpers = await window.loadCardHelpers();
      const el = await helpers.createCardElement(config);
      if (el) return el;
    }
  } catch (e) {
    /* fall through */
  }
  const defined = await Promise.race([
    customElements.whenDefined("hui-card").then(() => true),
    new Promise((r) => setTimeout(() => r(false), 4000)),
  ]);
  if (defined) return viaHuiCard();
  // Last resort: our own look-alike of the compact area card, so the layout still fits.
  const el = document.createElement("enhanced-compact-area");
  el.setConfig(config);
  return el;
}

/** Look-alike of HA's compact vertical area card. Only used if HA's own can't be created. */
class EnhancedCompactArea extends HTMLElement {
  setConfig(config) {
    this._config = config;
    this._render();
  }
  set hass(hass) {
    this._hass = hass;
    this._render();
  }
  _render() {
    const hass = this._hass;
    const cfg = this._config;
    if (!hass || !cfg) return;
    if (!this.shadowRoot) {
      this.attachShadow({ mode: "open" });
      this.shadowRoot.addEventListener("click", () => {
        if (cfg.tap_action?.action === "navigate") navigate(cfg.tap_action.navigation_path);
      });
    }
    const area = hass.areas?.[cfg.area];
    if (!area) return;
    const ids = entitiesForArea(hass, cfg.area, cfg.exclude_entities || []);
    const sig = signature(hass, ids) + area.name + area.icon;
    if (sig === this._sig) return;
    this._sig = sig;
    const sum = summarize(hass, ids, { power_exclude: cfg.exclude_entities });
    const parts = [];
    const temp = avgSensor(hass, ids, "temperature", area.temperature_entity_id);
    if (temp && (cfg.sensor_classes || []).includes("temperature")) parts.push(`${fmtNum(temp.value)} ${temp.unit}`);
    if ((cfg.sensor_classes || []).includes("power") && sum.power.sensors.length) parts.push(fmtPower(sum.power.value));
    const alertCls = (cfg.alert_classes || ["moisture", "motion"]).find((c) =>
      ids.some((id) => domainOf(id) === "binary_sensor" && hass.states[id]?.state === "on" && hass.states[id].attributes.device_class === c)
    );
    const alertIcon = { moisture: "mdi:water-alert", motion: "mdi:motion-sensor", occupancy: "mdi:home-account", presence: "mdi:home-account" }[alertCls] || "mdi:alert-circle";
    this.shadowRoot.innerHTML = `
      <style>
        ${VARS_CSS}
        :host { height: 100%; }
        ha-card { height: 100%; box-sizing: border-box; padding: 8px; cursor: pointer; position: relative;
          display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px; text-align: center; overflow: hidden; }
        .icon { width: 36px; height: 36px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
          color: var(--ea-neutral-color); background: color-mix(in srgb, var(--ea-neutral-color) 20%, transparent); }
        .name { font-size: var(--ha-font-size-m, 14px); font-weight: var(--ha-font-weight-medium, 500); color: var(--primary-text-color);
          max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .sensors { font-size: var(--ha-font-size-s, 12px); color: var(--secondary-text-color); max-width: 100%; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .alert { position: absolute; top: 8px; left: 8px; width: 24px; height: 24px; border-radius: 12px; display: flex; align-items: center; justify-content: center;
          --c: var(--ea-presence-color); color: var(--c); background: color-mix(in srgb, var(--c) 20%, var(--ha-card-background, var(--card-background-color, #fff))); }
        .alert ha-icon { --mdc-icon-size: 16px; }
      </style>
      <ha-card>
        ${alertCls ? `<div class="alert"><ha-icon icon="${alertIcon}"></ha-icon></div>` : ""}
        <div class="icon"><ha-icon icon="${esc(area.icon || "mdi:texture-box")}"></ha-icon></div>
        <div class="name">${esc(area.name)}</div>
        ${parts.length ? `<div class="sensors">${esc(parts.join(" · "))}</div>` : ""}
      </ha-card>`;
  }
  getCardSize() {
    return 2;
  }
}

/* ------------------------------------------------------------------------ */
/* Base card                                                                 */
/* ------------------------------------------------------------------------ */

class EABaseCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._sig = null;
    this._chips = [];
    this.shadowRoot.addEventListener("click", (ev) => this._onClick(ev));
    this.shadowRoot.addEventListener("change", (ev) => this._ql?.handle(ev) || this._ko?.handle(ev));
  }
  connectedCallback() {
    this._ql?.connect();
    this._ko?.connect();
    // Re-render periodically so "Clear · 5m ago" stays fresh.
    this._timer = setInterval(() => {
      this._sig = null;
      this._update();
    }, 60000);
  }
  disconnectedCallback() {
    clearInterval(this._timer);
    this._ql?.disconnect();
    this._ko?.disconnect();
  }
  set hass(hass) {
    this._hass = hass;
    this._update();
  }
  get hass() {
    return this._hass;
  }
  _onClick(ev) {
    if (this._ql?.handle(ev) || this._ko?.handle(ev)) return;
    if (ev.composedPath().some((n) => n.dataset?.arrange !== undefined)) {
      ev.stopPropagation();
      openArrangeDialog(this._hass, this._config?.area);
      return;
    }
    const chipEl = ev.composedPath().find((n) => n.dataset && n.dataset.chip !== undefined);
    if (chipEl) {
      ev.stopPropagation();
      const chip = this._chips[Number(chipEl.dataset.chip)];
      if (chip) this._runChip(chip);
      return;
    }
    this._onCardClick?.(ev);
  }
  _runChip(chip) {
    const a = chip.action || {};
    if (a.type === "lights") {
      const on = this._summary.lights.on;
      if (on.length) this._hass.callService("light", "turn_off", { entity_id: on });
      else this._lightsOn();
    } else if (a.type === "more-info") {
      if (a.entity) moreInfo(this, a.entity);
      else this._onCardClick?.();
    }
  }
}

/* ------------------------------------------------------------------------ */
/* Area card                                                                 */
/* ------------------------------------------------------------------------ */

class EnhancedAreaCard extends EABaseCard {
  constructor() {
    super();
    this._ql = new QuickLabelController(this);
    this._ko = new KeepOnController(this);
  }

  static getStubConfig(hass) {
    const area = Object.values(hass.areas || {})[0];
    return { area: area?.area_id || "" };
  }

  setConfig(config) {
    if (!config || !(config.area || config.base?.area)) throw new Error("enhanced-area-card: 'area' is required");
    const area = config.area || config.base.area;
    this._config = { show_picture: true, ...config, area };
    this._wrapped = !!config.base;
    this._sig = null;
    if (this._wrapped) this._buildInner();
    this._update();
  }

  getCardSize() {
    if (this._wrapped && this._inner?.getCardSize) return this._inner.getCardSize();
    return 2;
  }
  getGridOptions() {
    if (this._wrapped) {
      return this._config.base.grid_options || this._inner?.getGridOptions?.() || { columns: 6, rows: 2 };
    }
    return { columns: 6, min_columns: 4, rows: "auto" };
  }

  /* ---- Quick presence labels ---- */

  /** The area to show the label controls for, or null. Only room pages (the strip) show them. */
  _qlArea() {
    const cfg = this._config;
    if (!cfg || !this._hass || !cfg.hide_header || cfg.quick_label === false) return null;
    return quickLabels.get(cfg.area) ? cfg.area : null;
  }

  _qlRender() {
    const slot = this.shadowRoot.querySelector(".qlslot");
    // Don't re-render under an open duration picker.
    if (!slot || this.shadowRoot.activeElement?.tagName === "SELECT") return;
    const area = this._qlArea();
    const name = this._hass?.areas?.[area]?.name || quickLabels.get(area)?.name || area;
    slot.innerHTML = area ? quickLabelHtml(area, name) : "";
  }

  /* ---- Keep lights on ---- */

  /** The area to show the keep-on controls for, or null. Only room pages (the strip) show them. */
  _koArea() {
    const cfg = this._config;
    if (!cfg || !this._hass || !cfg.hide_header || cfg.keep_on === false) return null;
    return keepOn.get(cfg.area) ? cfg.area : null;
  }

  _koRender() {
    const slot = this.shadowRoot.querySelector(".koslot");
    if (!slot || this.shadowRoot.activeElement?.tagName === "SELECT") return;
    const area = this._koArea();
    const name = this._hass?.areas?.[area]?.name || area;
    const html = area ? keepOnHtml(this._hass, area, name) : "";
    if (slot.__ko === html) return;
    slot.__ko = html;
    slot.innerHTML = html;
  }

  /* ---- Wrapped mode: the real built-in area card plus injected extras ---- */

  /** Add our extras to the built-in area card's own options (stays native, follows upstream). */
  _nativeConfig() {
    const cfg = this._config;
    const base = { ...cfg.base };
    const removed = ["temperature", "humidity", "power", "presence"].flatMap((c) => cfg.sources_excluded?.[c] || []);
    const exclude = [...new Set([...(base.exclude_entities || []), ...(cfg.exclude_entities || []), ...(cfg.power_exclude || []), ...removed])];
    if (exclude.length) base.exclude_entities = exclude;
    if (cfg.native_power !== false && cfg.show_power !== false) {
      const sc = base.sensor_classes ? [...base.sensor_classes] : ["temperature", "humidity"];
      if (!sc.includes("power")) sc.push("power");
      base.sensor_classes = sc;
    }
    if (cfg.show_presence !== false) {
      const ac = base.alert_classes ? [...base.alert_classes] : ["moisture", "motion"];
      // Occupancy/presence first-class, ahead of plain motion (compact cards only show the first icon).
      const motionIdx = ac.indexOf("motion");
      const add = ["occupancy", "presence"].filter((c) => !ac.includes(c));
      ac.splice(motionIdx === -1 ? ac.length : motionIdx, 0, ...add);
      base.alert_classes = ac;
    }
    return base;
  }

  async _buildInner() {
    const nativeCfg = this._nativeConfig();
    const key = JSON.stringify(nativeCfg);
    if (key === this._innerKey) return;
    this._innerKey = key;
    const el = await createNativeCard(nativeCfg);
    this._inner = el;
    if (this._hass) el.hass = this._hass;
    this.shadowRoot.innerHTML = `
      <style>
        ${VARS_CSS}
        :host { height: 100%; }
        /* Never grow past the grid cell HA gave us (fixed rows on the Overview). */
        .wrap { position: relative; height: 100%; overflow: hidden; border-radius: var(--ha-card-border-radius, 12px); }
        .wrap > .inner, .inner > * { height: 100%; display: block; }
        /* Lights on: tint the card border with the light colour, as HA does for active tiles. */
        .wrap.lit { --ha-card-border-color: var(--ea-light-color); }
        ${KIND_CSS}
        .badges {
          position: absolute; top: 8px; right: 8px; z-index: 2;
          display: flex; flex-direction: column; align-items: flex-end; gap: 4px;
          pointer-events: none;
        }
        /* Styled like HA's tile/area icons: colour on a 20% tint of the same colour. */
        .badge {
          pointer-events: auto; cursor: pointer; border: none; font-family: inherit;
          display: inline-flex; align-items: center; justify-content: center; gap: 2px;
          min-width: 24px; height: 24px; padding: 0 4px; box-sizing: border-box; border-radius: 12px;
          font-size: var(--ha-font-size-xs, 10px); font-weight: var(--ha-font-weight-bold, 600); line-height: 1;
          color: var(--chip-color);
          background: color-mix(in srgb, var(--chip-color) 20%, var(--ha-card-background, var(--card-background-color, #fff)));
          -webkit-tap-highlight-color: transparent;
        }
        .badge span { padding-right: 2px; }
        .badge:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 1px; }
        .badge ha-icon { --mdc-icon-size: 16px; }
      </style>
      <div class="wrap"><div class="inner"></div><div class="badges"></div></div>`;
    this.shadowRoot.querySelector(".inner").appendChild(el);
    this._sig = null;
    this._update();
  }

  _updateWrapped() {
    const hass = this._hass;
    const cfg = this._config;
    if (this._inner) this._inner.hass = hass;
    const wrap = this.shadowRoot.querySelector(".wrap");
    if (!wrap) return;
    const area = hass.areas?.[cfg.area];
    const ids = this._ids();
    const sig = signature(hass, ids);
    if (sig === this._sig) return;
    this._sig = sig;
    const sum = summarize(hass, ids, cfg);
    this._summary = sum;

    // Pick the overlay badges. Presence and power are already rendered natively by the
    // area card (alert_classes / sensor_classes), so the overlay covers what it can't show.
    const want = cfg.badges || ["lights", "alerts", "openings", "locks", "media", "climate"];
    const all = buildChips(hass, sum, { ...cfg, show_presence: false, show_power: cfg.native_power === false && cfg.show_power !== false, _areaName: area?.name }, {});
    const byKind = Object.fromEntries(all.map((c) => [c.kind, c]));
    // Lights only earn a badge while on; idle climate isn't worth one.
    if (byKind.lights?.state !== "on") delete byKind.lights;
    if (byKind.climate?.state === "idle") delete byKind.climate;
    const chips = want.map((k) => byKind[k]).filter(Boolean).slice(0, cfg.max_badges ?? 3);
    // Badges are compact: icon, plus a count where it means something.
    const label = (c) => {
      if (c.kind === "lights") return sum.lights.on.length > 1 ? String(sum.lights.on.length) : "";
      if (c.kind === "power") return c.text;
      return c.count > 1 ? String(c.count) : "";
    };
    this._chips = chips;
    wrap.classList.toggle("lit", cfg.show_glow !== false && sum.lights.on.length > 0);
    this.shadowRoot.querySelector(".badges").innerHTML = chipsHtml(chips, "badge", label);
  }

  _ids() {
    const h = this._hass;
    const ids = entitiesForArea(h, this._config.area, this._config.exclude_entities || []);
    return ids.concat(this._config.extra_entities || []);
  }

  _lightsOn() {
    this._hass.callService("light", "turn_on", {}, { area_id: this._config.area });
  }

  _onCardClick(ev) {
    const c = this._config;
    if (this._wrapped) {
      // Real clicks on the built-in card are handled by the card itself.
      if (!ev && c.base.tap_action?.action === "navigate") navigate(c.base.tap_action.navigation_path);
      return;
    }
    if (c.navigation_path) navigate(c.navigation_path);
  }

  _update() {
    const hass = this._hass;
    const cfg = this._config;
    if (!hass || !cfg) return;
    if (this._wrapped) return this._updateWrapped();
    const area = hass.areas?.[cfg.area];
    const ids = this._ids();
    const sig =
      signature(hass, ids) +
      (area ? area.name + area.icon + area.picture + area.temperature_entity_id + area.humidity_entity_id : "") +
      (hass.themes?.darkMode ? "d" : "l");
    if (cfg.hide_header && cfg.quick_label !== false) quickLabels.load(hass);
    if (cfg.hide_header && cfg.keep_on !== false) {
      keepOn.load(hass);
      this._koRender(); // follows the switch's state, which isn't in the room signature
    }
    if (sig === this._sig) return;
    // Re-rendering would close an open duration picker; catch up on the next update.
    if (this.shadowRoot.activeElement?.tagName === "SELECT") return;
    this._sig = sig;

    if (!area) {
      this.shadowRoot.innerHTML = `<ha-card><div style="padding:16px">Area <b>${esc(cfg.area)}</b> not found</div></ha-card>`;
      return;
    }

    const sum = summarize(hass, ids, cfg);
    this._summary = sum;
    const temp = cfg.show_temperature !== false ? avgSensor(hass, ids, "temperature", cfg.temperature_entity || area.temperature_entity_id, cfg.sources_excluded?.temperature) : null;
    const hum = cfg.show_humidity !== false ? avgSensor(hass, ids, "humidity", cfg.humidity_entity || area.humidity_entity_id, cfg.sources_excluded?.humidity) : null;
    const chips = buildChips(hass, sum, { ...cfg, _areaName: area.name });
    this._chips = chips;

    const lit = sum.lights.on.length > 0;
    const occupied = sum.presence.occupied;
    const picture = cfg.show_picture && area.picture;
    const climate = sum.climate[0] ? hass.states[sum.climate[0]].attributes : null;
    const current = temp?.value ?? climate?.current_temperature ?? null;
    const tempUnit = temp?.unit || hass.config?.unit_system?.temperature || "°";

    if (cfg.hide_header) {
      // "Strip" mode: the chips, then the label controls, at the top of area pages.
      // `quick_label_only`: just the label controls (the strip is switched off).
      const strip = cfg.quick_label_only ? "" : `<div class="chips">${chipsHtml(chips)}</div>`;
      const arrange = cfg.arrange
        ? `<button type="button" class="arrange" data-arrange title="Change the order of this room's sections and devices"><ha-icon icon="mdi:swap-vertical"></ha-icon><span>Rearrange</span></button>`
        : "";
      this.shadowRoot.innerHTML = `
        <style>${VARS_CSS}${CHIP_CSS}${QL_CSS}${KO_CSS}
          .top { display: flex; align-items: flex-start; gap: 8px; }
          .top .chips { flex: 1; min-width: 0; }
          .top:not(:has(.chips)) { justify-content: flex-end; }
          .arrange {
            flex: none; margin-left: auto; display: inline-flex; align-items: center; gap: 4px; height: 32px; padding: 0 12px;
            border: none; border-radius: 16px; font-family: inherit; cursor: pointer;
            font-size: var(--ha-font-size-s, 12px); font-weight: var(--ha-font-weight-medium, 500);
            color: var(--primary-text-color); background: color-mix(in srgb, var(--primary-text-color) 8%, transparent);
            -webkit-tap-highlight-color: transparent;
          }
          .arrange ha-icon { --mdc-icon-size: 16px; }
          .arrange:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 1px; }
          .top + .slots { margin-top: 8px; }
          .slots { display: flex; flex-wrap: wrap; gap: 8px; }
          .slots:not(:has(:not(:empty))) { display: none; }
          .qlslot, .koslot { flex: 1 1 280px; max-width: 360px; }
          .qlslot:empty, .koslot:empty { display: none; }
        </style>
        ${strip || arrange ? `<div class="top">${strip}${arrange}</div>` : ""}
        <div class="slots"><div class="qlslot"></div><div class="koslot"></div></div>`;
      this._qlRender();
      this._koRender();
      return;
    }

    const meta = [];
    if (current !== null) meta.push(`<span><ha-icon icon="mdi:thermometer"></ha-icon>${fmtNum(current)}${esc(tempUnit)}</span>`);
    if (hum) meta.push(`<span><ha-icon icon="mdi:water-percent"></ha-icon>${fmtNum(hum.value, 0)}%</span>`);

    this.shadowRoot.innerHTML = `
      <style>
        ${VARS_CSS}
        ${CHIP_CSS}
        ha-card {
          position: relative; overflow: hidden; height: 100%; box-sizing: border-box;
          padding: 12px; display: flex; flex-direction: column; gap: 10px;
          cursor: ${cfg.navigation_path ? "pointer" : "default"};
          transition: box-shadow 0.3s, border-color 0.3s;
        }
        ha-card.lit { border-color: var(--ea-light-color); }
        .bg {
          position: absolute; inset: 0; background-size: cover; background-position: center;
          opacity: 0.22; pointer-events: none;
        }
        .top { position: relative; display: flex; align-items: center; gap: 12px; min-width: 0; }
        .icon {
          position: relative; flex: none; width: 36px; height: 36px; border-radius: 50%;
          display: flex; align-items: center; justify-content: center;
          --tile-color: var(--ea-neutral-color);
          color: var(--tile-color);
          background: color-mix(in srgb, var(--tile-color) 20%, transparent);
        }
        .lit .icon { --tile-color: var(--ea-light-color); }
        .icon ha-icon { --mdc-icon-size: 24px; }
        .dot {
          position: absolute; right: -2px; top: -2px; width: 10px; height: 10px; border-radius: 50%;
          background: var(--ea-presence-color);
          border: 2px solid var(--ha-card-background, var(--card-background-color, #fff));
        }
        .name { flex: 1; min-width: 0; }
        .title { font-size: var(--ha-font-size-m, 14px); font-weight: var(--ha-font-weight-medium, 500); letter-spacing: 0.1px; line-height: 20px; color: var(--primary-text-color); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
        .meta { display: flex; gap: 8px; font-size: var(--ha-font-size-s, 12px); line-height: 16px; letter-spacing: 0.4px; color: var(--primary-text-color); }
        .meta span { display: inline-flex; align-items: center; gap: 2px; }
        .meta ha-icon { --mdc-icon-size: 14px; color: var(--secondary-text-color); }
        /* Chips inside the card: smaller, tinted, borderless (like tile card features). */
        ha-card .chip { height: 28px; border-radius: 14px; padding: 0 10px 0 6px; border: none; box-shadow: none;
          background: color-mix(in srgb, var(--chip-color) 12%, transparent); }
        ha-card .chip ha-icon { --mdc-icon-size: 16px; }
        .arrow { color: var(--secondary-text-color); --mdc-icon-size: 20px; opacity: 0.6; }
        .chips { position: relative; }
        .chips:empty { display: none; }
      </style>
      <ha-card class="${lit ? "lit" : ""} ${occupied ? "occupied" : ""}">
        ${picture ? `<div class="bg" style="background-image:${esc(cssUrl(area.picture))}"></div>` : ""}
        <div class="top">
          <div class="icon">
            <ha-icon icon="${esc(area.icon || cfg.icon || "mdi:texture-box")}"></ha-icon>
            ${occupied ? `<div class="dot" title="Occupied"></div>` : ""}
          </div>
          <div class="name">
            <div class="title">${esc(cfg.name || area.name)}</div>
            ${meta.length ? `<div class="meta">${meta.join("")}</div>` : ""}
          </div>
          ${cfg.navigation_path ? `<ha-icon class="arrow" icon="mdi:chevron-right"></ha-icon>` : ""}
        </div>
        <div class="chips">${chipsHtml(chips)}</div>
      </ha-card>
    `;
  }
}

/* ------------------------------------------------------------------------ */
/* Home summary card                                                         */
/* ------------------------------------------------------------------------ */

class EnhancedHomeSummaryCard extends EABaseCard {
  static getStubConfig() {
    return {};
  }
  setConfig(config) {
    this._config = { ...(config || {}) };
    this._sig = null;
    this._update();
  }
  getCardSize() {
    return 1;
  }
  getGridOptions() {
    return { columns: "full", rows: "auto" };
  }
  _lightsOn() {
    /* never turn on every light in the house from a single tap */
  }
  _update() {
    const hass = this._hass;
    const cfg = this._config;
    if (!hass || !cfg) return;
    const exclude = cfg.exclude_entities || [];
    const ids = Object.keys(hass.states).filter((id) => isVisibleEntity(hass, id, exclude));
    const hiddenAreas = new Set(cfg.hide_areas || []);
    const index = areaIndex(hass);
    const sig = signature(hass, ids);
    if (sig === this._sig) return;
    this._sig = sig;

    const sum = summarize(hass, ids, cfg);
    this._summary = sum;
    // Occupied rooms
    let occupiedRooms = [];
    for (const area of Object.values(hass.areas || {})) {
      if (hiddenAreas.has(area.area_id)) continue;
      const aIds = (index.get(area.area_id) || []).filter((id) => {
        const s = hass.states[id];
        return s && domainOf(id) === "binary_sensor" && PRESENCE_CLASSES.includes(s.attributes.device_class) && s.state === "on";
      });
      if (aIds.length) occupiedRooms.push(area.name);
    }
    const chips = buildChips(hass, sum, { show_climate: false, show_battery: false, ...cfg }, { home: true });
    // Home-only: total power uses a dedicated meter if supplied (avoids double counting).
    if (cfg.power_entity && hass.states[cfg.power_entity]) {
      const s = hass.states[cfg.power_entity];
      const f = POWER_FACTORS[s.attributes.unit_of_measurement] ?? 1;
      const i = chips.findIndex((c) => c.kind === "power");
      const chip = { kind: "power", icon: "mdi:home-lightning-bolt", text: fmtPower((num(s.state) ?? 0) * f), action: { type: "more-info", entity: cfg.power_entity }, title: friendly(hass, cfg.power_entity) };
      if (i >= 0) chips[i] = chip;
      else chips.splice(1, 0, chip);
    }
    if (cfg.show_presence !== false && occupiedRooms.length) {
      chips.splice(1, 0, {
        kind: "presence",
        state: "on",
        icon: "mdi:home-account",
        text: occupiedRooms.length === 1 ? occupiedRooms[0] : `${occupiedRooms.length} rooms`,
        action: {},
        title: "Occupied: " + occupiedRooms.join(", "),
      });
    }
    this._chips = chips;

    this.shadowRoot.innerHTML = `
      <style>
        ${VARS_CSS}
        ${CHIP_CSS}
        .wrap { display: flex; align-items: center; min-height: 40px; }
        .empty { color: var(--secondary-text-color); font-size: 14px; }
      </style>
      <div class="wrap">
        ${chips.length ? `<div class="chips">${chipsHtml(chips)}</div>` : `<div class="empty">All quiet</div>`}
      </div>
    `;
  }
}

/* ------------------------------------------------------------------------ */
/* Dashboard strategy                                                        */
/* ------------------------------------------------------------------------ */

function tile(entity, extra = {}) {
  return { type: "tile", entity, ...extra };
}

function cardsForGroup(hass, group, ids) {
  const cards = [];
  for (const id of ids) {
    const d = domainOf(id);
    if (d === "camera") {
      cards.push({ type: "picture-entity", entity: id, show_state: false, grid_options: { columns: 12 } });
    } else if (d === "media_player") {
      cards.push({ type: "media-control", entity: id, grid_options: { columns: 12 } });
    } else if (d === "climate") {
      cards.push({ type: "thermostat", entity: id, grid_options: { columns: 12 } });
    } else if (d === "light") {
      cards.push(tile(id, { features: [{ type: "light-brightness" }], features_position: "inline" }));
    } else if (d === "cover") {
      cards.push(tile(id, { features: [{ type: "cover-open-close" }], features_position: "inline" }));
    } else {
      cards.push(tile(id));
    }
  }
  return cards;
}

function groupEntities(hass, ids) {
  const groups = GROUPS.map((g) => ({ ...g, ids: [] }));
  const other = { key: "other", title: "Other", icon: "mdi:dots-horizontal", ids: [] };
  for (const id of ids) {
    const d = domainOf(id);
    const g = groups.find((x) => x.domains.includes(d));
    (g || other).ids.push(id);
  }
  for (const g of groups.concat(other)) g.ids.sort((a, b) => friendly(hass, a).localeCompare(friendly(hass, b)));
  return groups.concat(other).filter((g) => g.ids.length);
}

function areaSections(hass, ids, config) {
  return groupEntities(hass, ids).map((g) => {
    const heading = { type: "heading", heading: g.title, icon: g.icon };
    // Lights group gets an "all off/on" toggle in the heading.
    if (g.key === "lights" && g.ids.length > 1) {
      heading.badges = [];
      heading.tap_action = { action: "none" };
    }
    return { type: "grid", cards: [heading, ...cardsForGroup(hass, g, g.ids)] };
  });
}

function areaPath(areaId) {
  return `area-${areaId.replace(/[^a-z0-9_-]/gi, "-")}`;
}

class EnhancedAreasStrategy extends HTMLElement {
  /**
   * config: {
   *   title, hide_areas[], area_order[], exclude_entities[], power_exclude[],
   *   home_power_entity, show_unassigned (default true), show_summary (default true),
   *   show_weather (default true), floor_column_span (default 2), card: {...area card options}
   * }
   */
  static async generate(config, hass) {
    const cfg = config || {};
    const hide = new Set(cfg.hide_areas || []);
    const exclude = cfg.exclude_entities || [];
    const cardOpts = { ...(cfg.card || {}), power_exclude: cfg.power_exclude || [], exclude_entities: exclude };
    const areas = sortedAreas(hass, cfg.area_order).filter((a) => !hide.has(a.area_id));
    const floors = sortedFloors(hass);
    const span = cfg.floor_column_span ?? cfg.max_columns ?? 3;

    const areaCard = (a) => ({
      type: "custom:enhanced-area-card",
      area: a.area_id,
      navigation_path: areaPath(a.area_id),
      ...cardOpts,
      grid_options: { columns: cfg.area_card_columns ?? 12, rows: "auto" },
    });

    /* ---- Overview ---- */
    const sections = [];
    const persons = Object.keys(hass.states).filter((id) => domainOf(id) === "person").sort();
    const weather = Object.keys(hass.states).filter((id) => domainOf(id) === "weather").sort();

    const topCards = [];
    if (cfg.show_summary !== false) {
      topCards.push({
        type: "custom:enhanced-home-summary-card",
        power_entity: cfg.home_power_entity,
        power_exclude: cfg.power_exclude || [],
        exclude_entities: exclude,
        hide_areas: cfg.hide_areas || [],
        grid_options: { columns: "full" },
      });
    }
    if (cfg.show_weather !== false && weather.length) {
      topCards.push({ type: "weather-forecast", entity: weather[0], forecast_type: "daily", show_forecast: true, grid_options: { columns: "full" } });
    }
    if (topCards.length) sections.push({ type: "grid", column_span: span, cards: topCards });

    const floorIds = new Set(floors.map((f) => f.floor_id));
    const byFloor = (fid) => areas.filter((a) => (fid === null ? !a.floor_id || !floorIds.has(a.floor_id) : a.floor_id === fid));

    const pushFloorSection = (title, icon, list) => {
      if (!list.length) return;
      const cards = [];
      if (title) cards.push({ type: "heading", heading: title, icon, heading_style: "title" });
      for (const a of list) cards.push(areaCard(a));
      sections.push({ type: "grid", column_span: span, cards });
    };
    for (const f of floors) pushFloorSection(f.name, f.icon || "mdi:home-floor-" + (f.level ?? 0), byFloor(f.floor_id));
    pushFloorSection(floors.length ? "Other areas" : "Areas", "mdi:texture-box", byFloor(null));

    if (!areas.length) {
      sections.push({
        type: "grid",
        cards: [{ type: "markdown", content: "No areas found. Create areas under **Settings → Areas, labels & zones** and assign devices to them." }],
      });
    }

    const overview = {
      title: cfg.overview_title || "Overview",
      path: "home",
      icon: "mdi:home",
      type: "sections",
      max_columns: cfg.max_columns ?? 3,
      badges: persons.map((id) => ({ type: "entity", entity: id, show_name: false, show_state: true, show_icon: true })),
      sections,
    };

    /* ---- Area subviews ---- */
    const areaViews = areas.map((a) => {
      const ids = entitiesForArea(hass, a.area_id, exclude);
      const s = areaSections(hass, ids, cfg);
      return {
        title: a.name,
        path: areaPath(a.area_id),
        icon: a.icon || "mdi:texture-box",
        subview: true,
        back_path: "home",
        type: "sections",
        max_columns: cfg.max_columns ?? 3,
        header: { card: { type: "custom:enhanced-area-card", area: a.area_id, ...cardOpts, show_picture: true } },
        sections: s.length ? s : [{ type: "grid", cards: [{ type: "markdown", content: "No entities in this area yet." }] }],
      };
    });

    const views = [overview, ...areaViews];

    /* ---- Unassigned ---- */
    if (cfg.show_unassigned !== false) {
      const unassigned = (areaIndex(hass).get(null) || [])
        .filter((id) => isVisibleEntity(hass, id, exclude))
        .filter((id) => !["person", "weather"].includes(domainOf(id)) && hass.states[id]);
      // Entities in hidden areas are hidden on purpose; don't resurface them.
      if (unassigned.length) {
        views.push({
          title: "Other",
          path: "other",
          icon: "mdi:devices",
          type: "sections",
          max_columns: cfg.max_columns ?? 3,
          sections: areaSections(hass, unassigned, cfg),
        });
      }
    }

    // Allow users to append their own hand-written views.
    if (Array.isArray(cfg.extra_views)) views.push(...cfg.extra_views);

    return { title: cfg.title, views };
  }
}

/* ------------------------------------------------------------------------ */
/* Upstream injection: wrap Home Assistant's own "home" (Overview) strategies */
/* ------------------------------------------------------------------------ */
/*
 * Home Assistant's default Overview (2026.2+) is the built-in `home` dashboard strategy, which
 * emits views driven by the built-in view strategies `home-overview`, `home-area`, ... .
 * Rather than re-implementing them, we let HA generate them exactly as upstream does, then
 * post-process the output: built-in area cards are swapped for `enhanced-area-card` wrappers
 * (which render the very same native card plus extras), and area pages get a status strip.
 * Whenever HA updates its Overview, this dashboard picks the changes up automatically.
 */

const MARKER = "enhanced_areas";

/** Global opt-in, used to enhance HA's real Overview panel too (see README). */
function globalOptions() {
  if (window.enhancedAreas) return window.enhancedAreas === true ? {} : window.enhancedAreas;
  try {
    // e.g. /local/enhanced-areas.js?enhance_overview=1&power_exclude=sensor.a,sensor.b&badges=lights,media&max_badges=2
    const q = new URL(import.meta.url).searchParams;
    if (q.has("enhance_overview") && q.get("enhance_overview") !== "0") {
      const list = (k) => (q.get(k) ? q.get(k).split(",").map((x) => x.trim()).filter(Boolean) : undefined);
      const bool = (k) => (q.has(k) ? !["0", "false", "no"].includes(q.get(k)) : undefined);
      const card = {};
      if (list("badges")) card.badges = list("badges");
      if (q.has("max_badges")) card.max_badges = Number(q.get("max_badges"));
      for (const k of ["show_glow", "show_power", "show_presence", "native_power"]) if (bool(k) !== undefined) card[k] = bool(k);
      if (bool("quick_labels") !== undefined) card.quick_label = bool("quick_labels");
      if (bool("keep_on") !== undefined) card.keep_on = bool("keep_on");
      return {
        card,
        power_exclude: list("power_exclude") || [],
        exclude_entities: list("exclude_entities") || [],
        area_strip: bool("area_strip"),
        strip_names: bool("strip_names"),
        arrange: bool("arrange"),
        floor_status: bool("floor_status"),
      };
    }
  } catch (e) {
    /* ignore */
  }
  return null;
}

function mapCardTree(card, fn) {
  if (!card || typeof card !== "object") return card;
  let c = fn(card);
  if (Array.isArray(c.cards)) c = { ...c, cards: c.cards.map((x) => mapCardTree(x, fn)) };
  if (c.card && typeof c.card === "object") c = { ...c, card: mapCardTree(c.card, fn) };
  return c;
}

function mapViewCards(view, fn) {
  const v = { ...view };
  if (Array.isArray(v.sections)) v.sections = v.sections.map((sec) => mapCardTree(sec, fn));
  if (Array.isArray(v.cards)) v.cards = v.cards.map((c) => mapCardTree(c, fn));
  return v;
}

function cardOptions(opts, areaId) {
  const out = { ...(opts.card || {}), power_exclude: opts.power_exclude, exclude_entities: opts.exclude_entities };
  const ex = opts.sources?.[areaId];
  if (ex) out.sources_excluded = ex;
  return out;
}

/** Per-room source choices made in the integration's Configure dialog (if installed). */
async function fetchSources(hass) {
  try {
    const r = await hass.callWS({ type: "overview_extras/sources" });
    return r?.excluded || {};
  } catch (e) {
    return {}; // integration not installed (plain resource) or older version
  }
}

/* ------------------------------------------------------------------------ */
/* Names without the room (or floor) in them                                 */
/* ------------------------------------------------------------------------ */

const SEP = "\\s\\-–—:·|/,_";
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const isSep = (c) => c === undefined || new RegExp(`[${SEP}()]`, "u").test(c);

/**
 * "Kitchen Ceiling Light" in the Kitchen -> "Ceiling Light". The place name must be whole
 * word(s), written with spaces, separators or CamelCase: "LivingRoomLamp", "living_room_lamp"
 * and "Living Room Lamp" all become "Lamp" in the Living Room, but "Kitchenette" stays.
 * Returns null when nothing would be left ("Kitchen" in the Kitchen).
 */
function stripPlaceName(name, place) {
  if (typeof name !== "string" || !name || !place) return name;
  const words = place.trim().split(new RegExp(`[${SEP}]+`, "u")).filter(Boolean);
  if (!words.length) return name;
  const re = new RegExp(`${words.map(escRe).join(`[${SEP}]*`)}(?:'s|’s)?`, "giu");
  let changed = false;
  let out = name.replace(re, (match, offset, str) => {
    const before = str[offset - 1];
    const after = str[offset + match.length];
    // Starts a word: at the start, after a separator, or a capital after lower case ("MyKitchen").
    const startOk = isSep(before) || (/[\p{Ll}\d]/u.test(before) && /^\p{Lu}/u.test(match));
    // Ends a word: at the end, before a separator, or before a capital ("KitchenLight").
    // Not before a digit: "Bedroom1" is likely another room.
    const endOk = isSep(after) || /\p{Lu}/u.test(after);
    if (!startOk || !endOk) return match;
    changed = true;
    return isSep(before) || isSep(after) ? "" : " "; // "MyKitchenLight" -> "My Light"
  });
  if (!changed) return name;
  out = out
    .replace(/\(\s*\)/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(new RegExp(`^[${SEP}]+|[${SEP}]+$`, "gu"), "")
    .trim();
  if (!out) return null;
  // Keep a capital at the start: "Kitchen ceiling light" -> "Ceiling light".
  if (/^\p{Lu}/u.test(name) && /^\p{Ll}/u.test(out)) out = out[0].toUpperCase() + out.slice(1);
  return out;
}

/** The name HA would show for a card's entity, as plain text. */
function displayName(hass, entityId, nameConfig) {
  if (typeof nameConfig === "string") return nameConfig;
  const st = hass.states?.[entityId];
  if (!st) return undefined;
  try {
    if (typeof hass.formatEntityName === "function") return hass.formatEntityName(st, nameConfig);
  } catch (e) {
    /* older HA */
  }
  return st.attributes?.friendly_name;
}

/** A tile/entity card with the place's name taken out of its name (untouched if there's nothing to take). */
function withoutPlaceName(hass, card, place) {
  if (!card?.entity || !place) return card;
  const full = displayName(hass, card.entity, card.name);
  const short = stripPlaceName(full, place);
  return short && short !== full ? { ...card, name: short } : card;
}

/* ------------------------------------------------------------------------ */
/* Saved arrangement: device order per room, entities per floor              */
/* ------------------------------------------------------------------------ */

let _arrangement = null;

/** {areas: {area_id: {sections:[key], cards:{key:[entity_id]}}}, floor_entities: {floor_id:[entity_id]}} */
function fetchArrangement(hass) {
  if (!_arrangement) {
    _arrangement = hass
      .callWS({ type: "overview_extras/arrangement" })
      .then((r) => ({ areas: r?.areas || {}, floor_entities: r?.floor_entities || {} }))
      .catch(() => ({ areas: {}, floor_entities: {} })); // integration not installed or older
  }
  return _arrangement;
}
const forgetArrangement = () => (_arrangement = null);

/** The last room pages we generated, for the Rearrange dialog: area_id -> [{key, title, items:[{id, name}]}]. */
const roomModels = new Map();

const isSpacer = (sec) =>
  sec?.column_span && sec.cards?.length === 1 && sec.cards[0].type === "heading" && sec.cards[0].heading_style === "subtitle" && !sec.cards[0].heading;

/**
 * A stable key for a room page section. HA's category sections (Lights, Climate, Scenes, ...)
 * have a heading icon; device sections don't, and hold one device's entities.
 */
function sectionKey(hass, sec) {
  const head = sec?.cards?.[0];
  if (!head || head.type !== "heading") return null;
  if (head.icon) return `cat:${head.icon}`;
  const ids = sec.cards.slice(1).map((c) => c.entity).filter(Boolean);
  const devs = new Set(ids.map((id) => hass.entities?.[id]?.device_id || ""));
  if (devs.size === 1 && [...devs][0]) return `device:${[...devs][0]}`;
  return head.heading ? `head:${head.heading}` : null;
}

const byOrder = (order, keyOf) => {
  const rank = new Map(order.map((k, i) => [k, i]));
  // Unknown (new) things keep their place relative to each other, after the arranged ones.
  return (a, b) => (rank.get(keyOf(a)) ?? Infinity) - (rank.get(keyOf(b)) ?? Infinity);
};

/** Apply a saved order to a room page, strip the room's name, and remember the result for the dialog. */
function arrangeRoomPage(view, areaId, hass, opts) {
  if (!Array.isArray(view?.sections)) return view;
  const area = hass.areas?.[areaId];
  const saved = opts.arrangement?.areas?.[areaId];
  const spacerAt = view.sections.findIndex(isSpacer);
  const spacer = spacerAt === -1 ? null : view.sections[spacerAt];
  let secs = view.sections.filter((s) => s !== spacer).map((sec) => {
    const key = sectionKey(hass, sec);
    let cards = sec.cards || [];
    if (opts.strip_names !== false && area) {
      cards = cards.map((c) => {
        if (c.type === "tile" || c.type === "entity") return withoutPlaceName(hass, c, area.name);
        // Device sections are headed by the device's name: "Kitchen Fridge" -> "Fridge".
        if (c === cards[0] && c.type === "heading" && !c.icon && typeof c.heading === "string" && c.heading) {
          const short = stripPlaceName(c.heading, area.name);
          return short && short !== c.heading ? { ...c, heading: short } : c;
        }
        return c;
      });
    }
    const order = key && saved?.cards?.[key];
    if (order && cards[0]?.type === "heading") {
      cards = [cards[0], ...cards.slice(1).sort(byOrder(order, (c) => c.entity))];
    }
    return { key, sec: { ...sec, cards } };
  });
  if (saved?.sections?.length) secs = secs.sort(byOrder(saved.sections, (s) => s.key));

  const out = secs.map((s) => s.sec);
  if (spacer) {
    // HA puts a divider above the per-device sections. Keep it there while they're still all
    // together at the end; once they're mixed in with the others it no longer divides anything.
    const isCat = (s) => !!s.key?.startsWith("cat:");
    const firstDevice = secs.findIndex((s) => !isCat(s));
    if (firstDevice !== -1 && !secs.slice(firstDevice).some(isCat)) out.splice(firstDevice, 0, spacer);
  }
  roomModels.set(
    areaId,
    secs
      .filter((s) => s.key)
      .map((s) => ({
        key: s.key,
        title: s.sec.cards[0]?.heading || "",
        icon: s.sec.cards[0]?.icon,
        items: s.sec.cards
          .slice(1)
          .filter((c) => c.entity)
          .map((c) => ({ id: c.entity, name: displayName(hass, c.entity, c.name) || c.entity })),
      }))
  );
  return { ...view, sections: out };
}

/**
 * Status badges for a floor's heading, from the integration's floor summary entities:
 * presence, average temperature and humidity, lights on (only while any are), total power.
 */
function floorBadges(hass, floorId) {
  // Same icons and colours as the room cards and room strip (EA_COLORS), and HA's own
  // red/indigo for temperature and humidity, as on its room pages. HA only applies a
  // badge colour while the entity is active, so an empty floor shows neutral like a room.
  const id = (domain, cat) => `${domain}.overview_extras_floor_${floorId}_${cat}`;
  const has = (e) => !!hass.states?.[e];
  const more = { action: "more-info" };
  const badges = [];
  const presence = id("binary_sensor", "presence");
  if (has(presence)) {
    const on = { condition: "state", entity: presence, state: "on" };
    badges.push(
      { type: "entity", entity: presence, icon: "mdi:home-account", color: EA_COLORS.presence, show_state: false, tap_action: more, visibility: [on] },
      { type: "entity", entity: presence, icon: "mdi:home-outline", show_state: false, tap_action: more, visibility: [{ condition: "not", conditions: [on] }] }
    );
  }
  const temp = id("sensor", "temperature");
  if (has(temp)) badges.push({ type: "entity", entity: temp, icon: "mdi:thermometer", color: "red", tap_action: more });
  const hum = id("sensor", "humidity");
  if (has(hum)) badges.push({ type: "entity", entity: hum, icon: "mdi:water-percent", color: "indigo", tap_action: more });
  const lights = id("sensor", "lights");
  if (has(lights)) {
    badges.push({
      type: "entity", entity: lights, icon: "mdi:lightbulb", color: EA_COLORS.light, tap_action: more,
      visibility: [{ condition: "numeric_state", entity: lights, above: 0 }],
    });
  }
  const power = id("sensor", "power");
  if (has(power)) badges.push({ type: "entity", entity: power, icon: "mdi:flash", color: EA_COLORS.power, tap_action: more });
  return badges;
}

/**
 * Floors on the Overview: status badges next to each floor's name, and the entities tied to the
 * floor after its rooms (in a section of their own if the floor has no rooms).
 */
function enhanceFloors(view, hass, opts) {
  const floorEntities = opts.arrangement?.floor_entities || {};
  const status = opts.floor_status !== false;
  if (!Array.isArray(view?.sections) || (!status && !Object.keys(floorEntities).length)) return view;
  const hidden = new Set(opts.exclude_entities || []);
  const sections = [...view.sections];
  const floorOf = (sec) => {
    for (const c of sec?.cards || []) {
      const areaId = c.area || c.base?.area;
      const f = areaId && hass.areas?.[areaId]?.floor_id;
      if (f) return f;
    }
    return null;
  };
  let lastFloorSection = -1;
  const sectionOfFloor = new Map();
  sections.forEach((sec, i) => {
    const f = floorOf(sec);
    if (f && !sectionOfFloor.has(f)) sectionOfFloor.set(f, i);
    if (f) lastFloorSection = i;
  });
  const floors = Object.values(hass.floors || {}).sort((a, b) => (a.level ?? 0) - (b.level ?? 0) || a.name.localeCompare(b.name));
  const added = [];
  const withBadges = (heading, floorId) => {
    if (!status || heading?.type !== "heading") return heading;
    const badges = floorBadges(hass, floorId);
    return badges.length ? { ...heading, badges: [...(heading.badges || []), ...badges] } : heading;
  };
  for (const floor of floors) {
    const at0 = sectionOfFloor.get(floor.floor_id);
    if (at0 !== undefined) {
      const sec = sections[at0];
      sections[at0] = { ...sec, cards: [withBadges(sec.cards[0], floor.floor_id), ...sec.cards.slice(1)] };
    }
    const ids = (floorEntities[floor.floor_id] || []).filter((id) => hass.states?.[id] && !hidden.has(id));
    if (!ids.length) continue;
    const tiles = ids.map((id) => {
      const t = { type: "tile", entity: id };
      return opts.strip_names !== false ? withoutPlaceName(hass, t, floor.name) : t;
    });
    const at = sectionOfFloor.get(floor.floor_id);
    if (at !== undefined) {
      const sec = sections[at];
      sections[at] = { ...sec, cards: [...sec.cards, { type: "heading", heading: "On this floor", heading_style: "subtitle" }, ...tiles] };
    } else {
      const icon = floor.icon || (Number.isInteger(floor.level) && floor.level >= 0 && floor.level <= 3 ? `mdi:home-floor-${floor.level}` : "mdi:home-floor-a");
      added.push({ type: "grid", column_span: 3, cards: [withBadges({ type: "heading", heading: floor.name, heading_style: "title", icon }, floor.floor_id), ...tiles] });
    }
  }
  if (added.length) sections.splice(lastFloorSection === -1 ? sections.length : lastFloorSection + 1, 0, ...added);
  return { ...view, sections };
}

/* ------------------------------------------------------------------------ */
/* Rearrange dialog (room pages)                                             */
/* ------------------------------------------------------------------------ */

/** Drag rows by their handle (mouse, touch and pen). `onMove` runs after each drop. */
function makeSortable(list, onMove) {
  list.addEventListener("pointerdown", (ev) => {
    const handle = ev.target.closest?.(".handle");
    const row = handle?.closest(".row");
    if (!handle || row?.parentElement !== list) return;
    ev.preventDefault();
    row.classList.add("dragging");
    const move = (e) => {
      const rows = [...list.children].filter((r) => r !== row && r.classList.contains("row"));
      const before = rows.find((r) => {
        const b = r.getBoundingClientRect();
        return e.clientY < b.top + b.height / 2;
      });
      if (before) {
        if (row.nextElementSibling !== before) list.insertBefore(row, before);
      } else if (list.lastElementChild !== row) list.appendChild(row);
    };
    // On the window: moving the row in the DOM would drop a pointer capture on the handle.
    const up = () => {
      row.classList.remove("dragging");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      onMove?.();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  });
  // Arrow buttons, for keyboards and screen readers.
  list.addEventListener("click", (ev) => {
    const btn = ev.target.closest?.("[data-move]");
    const row = btn?.closest(".row");
    if (!btn || row?.parentElement !== list) return;
    ev.stopPropagation();
    if (btn.dataset.move === "up" && row.previousElementSibling) list.insertBefore(row, row.previousElementSibling);
    if (btn.dataset.move === "down" && row.nextElementSibling) list.insertBefore(row.nextElementSibling, row);
    btn.focus();
    onMove?.();
  });
}

const ARRANGE_CSS = `
  :host { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center;
    font-family: var(--ha-font-family-body, Roboto, sans-serif); color: var(--primary-text-color); }
  .scrim { position: absolute; inset: 0; background: rgba(0, 0, 0, 0.45); }
  .dialog { position: relative; box-sizing: border-box; width: min(480px, calc(100vw - 32px)); max-height: calc(100vh - 48px);
    display: flex; flex-direction: column; border-radius: var(--ha-dialog-border-radius, 24px);
    background: var(--ha-dialog-surface-background, var(--card-background-color, #fff)); box-shadow: 0 8px 32px rgba(0,0,0,.3); }
  header { padding: 20px 24px 8px; }
  h2 { margin: 0; font-size: var(--ha-font-size-xl, 20px); font-weight: var(--ha-font-weight-normal, 400); }
  p { margin: 6px 0 0; color: var(--secondary-text-color); font-size: var(--ha-font-size-s, 13px); }
  .body { overflow: auto; padding: 8px 16px; flex: 1; }
  .list { list-style: none; margin: 0; padding: 0; }
  .row { margin: 0 0 8px; border-radius: 12px; border: 1px solid var(--divider-color, #e0e0e0);
    background: var(--card-background-color, #fff); }
  .row.dragging { box-shadow: 0 4px 16px rgba(0,0,0,.25); border-color: var(--primary-color); position: relative; z-index: 1; }
  .line { display: flex; align-items: center; gap: 4px; min-height: 40px; padding: 0 4px 0 0; }
  .handle { flex: none; width: 40px; height: 40px; display: flex; align-items: center; justify-content: center;
    cursor: grab; touch-action: none; color: var(--secondary-text-color); }
  .row.dragging > .line > .handle { cursor: grabbing; }
  .label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .sec > .line .label { font-weight: var(--ha-font-weight-medium, 500); }
  .sec > .line ha-icon.icon { --mdc-icon-size: 20px; color: var(--secondary-text-color); flex: none; }
  .items { margin: 0 8px 8px 24px; }
  .items .row { margin-bottom: 4px; border-radius: 8px; }
  .items .line { min-height: 36px; }
  .items .handle { width: 36px; height: 36px; }
  button { font-family: inherit; cursor: pointer; }
  .move { flex: none; width: 32px; height: 32px; border: none; border-radius: 16px; background: none; color: var(--secondary-text-color);
    display: inline-flex; align-items: center; justify-content: center; padding: 0; --mdc-icon-size: 20px; }
  .move:hover { background: color-mix(in srgb, var(--primary-text-color) 8%, transparent); }
  footer { display: flex; gap: 8px; align-items: center; padding: 12px 24px 20px; }
  footer .grow { flex: 1; }
  .btn { height: 40px; padding: 0 16px; border-radius: 20px; border: none; font-size: var(--ha-font-size-m, 14px);
    font-weight: var(--ha-font-weight-medium, 500); background: none; color: var(--primary-color); }
  .btn.primary { background: var(--primary-color); color: var(--text-primary-color, #fff); }
  .btn:disabled { opacity: .5; cursor: default; }
  .error { color: var(--error-color, #db4437); padding: 0 24px; font-size: var(--ha-font-size-s, 13px); }
  button:focus-visible { outline: 2px solid var(--primary-color); outline-offset: 1px; }
`;

class OverviewExtrasArrangeDialog extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
  }
  open(hass, areaId) {
    this._hass = hass;
    this._areaId = areaId;
    const model = roomModels.get(areaId) || [];
    const area = hass.areas?.[areaId];
    const moveBtns = (what) => `
      <button class="move" data-move="up" title="Move ${esc(what)} up" aria-label="Move ${esc(what)} up"><ha-icon icon="mdi:chevron-up"></ha-icon></button>
      <button class="move" data-move="down" title="Move ${esc(what)} down" aria-label="Move ${esc(what)} down"><ha-icon icon="mdi:chevron-down"></ha-icon></button>`;
    const handle = `<span class="handle" title="Drag to move" aria-hidden="true"><ha-icon icon="mdi:drag"></ha-icon></span>`;
    const sections = model
      .map((s) => {
        const title = s.title || "Other";
        const items = s.items.length > 1
          ? `<ul class="list items">${s.items
              .map((it) => `<li class="row item" data-id="${esc(it.id)}"><div class="line">${handle}<span class="label">${esc(it.name)}</span>${moveBtns(it.name)}</div></li>`)
              .join("")}</ul>`
          : "";
        return `<li class="row sec" data-key="${esc(s.key)}"><div class="line">${handle}${s.icon ? `<ha-icon class="icon" icon="${esc(s.icon)}"></ha-icon>` : ""}<span class="label">${esc(title)}</span>${moveBtns(title)}</div>${items}</li>`;
      })
      .join("");
    this.shadowRoot.innerHTML = `
      <style>${ARRANGE_CSS}</style>
      <div class="scrim"></div>
      <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="t">
        <header><h2 id="t">Rearrange ${esc(area?.name || "room")}</h2>
          <p>Drag sections and devices into the order you want. Everyone sees the new order.</p></header>
        <div class="body">${sections ? `<ul class="list secs">${sections}</ul>` : "<p>Nothing to arrange in this room.</p>"}</div>
        <div class="error" hidden></div>
        <footer>
          <button class="btn" data-act="reset" title="Go back to Home Assistant's own order">Reset</button>
          <span class="grow"></span>
          <button class="btn" data-act="cancel">Cancel</button>
          <button class="btn primary" data-act="save"${sections ? "" : " disabled"}>Save</button>
        </footer>
      </div>`;
    this.shadowRoot.querySelectorAll(".list").forEach((l) => makeSortable(l));
    this.shadowRoot.addEventListener("click", (ev) => this._click(ev));
    this.shadowRoot.querySelector(".scrim").addEventListener("click", () => this.close());
    this._onKey = (ev) => ev.key === "Escape" && this.close();
    window.addEventListener("keydown", this._onKey);
    document.body.appendChild(this);
    this.shadowRoot.querySelector('[data-act="save"]')?.focus();
  }
  close() {
    window.removeEventListener("keydown", this._onKey);
    this.remove();
  }
  _layout() {
    const root = this.shadowRoot;
    const sections = [...root.querySelectorAll(".secs > .row")].map((r) => r.dataset.key);
    const cards = {};
    for (const r of root.querySelectorAll(".secs > .row")) {
      const ids = [...r.querySelectorAll(".items > .row")].map((x) => x.dataset.id);
      if (ids.length) cards[r.dataset.key] = ids;
    }
    return { sections, cards };
  }
  async _click(ev) {
    const act = ev.target.closest?.("[data-act]")?.dataset.act;
    if (!act) return;
    if (act === "cancel") return this.close();
    const layout = act === "reset" ? null : this._layout();
    this.shadowRoot.querySelectorAll("footer button").forEach((b) => (b.disabled = true));
    try {
      await this._hass.callWS({ type: "overview_extras/set_area_layout", area_id: this._areaId, layout });
      forgetArrangement();
      location.reload(); // HA rebuilds the page with the new order
    } catch (e) {
      const err = this.shadowRoot.querySelector(".error");
      err.hidden = false;
      err.textContent = `Couldn't save: ${e?.message || e}`;
      this.shadowRoot.querySelectorAll("footer button").forEach((b) => (b.disabled = false));
    }
  }
}
customElements.get("overview-extras-arrange-dialog") ||
  customElements.define("overview-extras-arrange-dialog", OverviewExtrasArrangeDialog);

function openArrangeDialog(hass, areaId) {
  document.querySelector("overview-extras-arrange-dialog")?.close();
  document.createElement("overview-extras-arrange-dialog").open(hass, areaId);
}

/** Swap every built-in area card for the enhanced wrapper (keeps its config verbatim). */
function enhanceAreaCards(view, opts) {
  return mapViewCards(view, (c) => {
    if (c.type !== "area" || !c.area) return c;
    const { grid_options, visibility, ...base } = c;
    const out = { type: "custom:enhanced-area-card", ...cardOptions(opts, c.area), area: c.area, base: { ...base, grid_options } };
    if (grid_options) out.grid_options = grid_options;
    if (visibility) out.visibility = visibility;
    return out;
  });
}

const VIEW_TRANSFORMS = {
  // The overview page: floors of area cards, favourites, summaries...
  "home-overview-view-strategy": (view, config, hass, opts) => enhanceFloors(enhanceAreaCards(view, opts), hass, opts),
  // An area page: add a status strip at the top, and enhance any area cards it may contain.
  "home-area-view-strategy": (view, config, hass, opts) => {
    let v = enhanceAreaCards(view, opts);
    if (config?.area) v = arrangeRoomPage(v, config.area, hass, opts);
    // With the strip off, rooms LD2410 Tuner can label (or whose lights can be kept on) still get those controls on their own,
    // and admins still get the Rearrange button.
    const strip = opts.area_strip !== false;
    const labels =
      (opts.card?.quick_label !== false && !!opts.quick?.[config?.area]) ||
      (opts.card?.keep_on !== false && !!opts.keep?.[config?.area]);
    const arrange = opts.arrange !== false && !!hass.user?.is_admin && (roomModels.get(config?.area)?.length || 0) > 1;
    if ((strip || labels || arrange) && config?.area && Array.isArray(v.sections)) {
      const card = { type: "custom:enhanced-area-card", ...cardOptions(opts, config.area), area: config.area, hide_header: true, grid_options: { columns: "full" } };
      if (!strip) card.quick_label_only = true;
      if (arrange) card.arrange = true;
      v.sections = [{ type: "grid", column_span: v.max_columns || 3, cards: [card] }, ...v.sections];
    }
    return v;
  },
};

function patchStrategyClass(name, cls) {
  if (!cls || cls.__enhancedAreasPatched || typeof cls.generate !== "function") return;
  const orig = cls.generate;
  cls.generate = async function (config, hass) {
    const view = await orig.call(this, config, hass);
    const opts = config?.[MARKER] ?? globalOptions();
    if (!opts || !view) return view;
    try {
      const o = { ...(opts === true ? {} : opts) };
      o.sources ??= await fetchSources(hass);
      o.arrangement ??= await fetchArrangement(hass);
      // Only room pages show the label controls.
      if (name === "home-area-view-strategy" && o.card?.quick_label !== false) o.quick ??= await quickLabels.load(hass);
      if (name === "home-area-view-strategy" && o.card?.keep_on !== false) o.keep ??= await keepOn.load(hass);
      return VIEW_TRANSFORMS[name](view, config, hass, o);
    } catch (e) {
      console.warn("[enhanced-areas] could not enhance", name, e);
      return view; // never break the upstream dashboard
    }
  };
  cls.__enhancedAreasPatched = true;
}

/**
 * HA's registry dialogs (2026.12) keep Save disabled until their own fields change ("dirty
 * tracking"). Our panels report their pending changes through the dialog's _currentState, so a
 * change in them enables Save, and they save when the dialog's Save succeeds.
 */
function oePanel(dialog, tag) {
  return (dialog.renderRoot || dialog.shadowRoot)?.querySelector(tag) || null;
}
function patchDirtyState(proto, tag) {
  const orig = proto._currentState;
  if (typeof orig !== "function") return;
  proto._currentState = function (...args) {
    const state = orig.apply(this, args);
    const pending = oePanel(this, tag)?.pending;
    return pending ? { ...state, overviewExtras: pending } : state;
  };
}
function markDialogDirty(panel) {
  // Walk up out of our shadow root to the dialog that hosts us.
  let node = panel;
  while (node && !(node.host && typeof node.host._updateDirtyState === "function")) node = node.parentNode || node.host;
  const dialog = node?.host;
  if (!dialog) return;
  try {
    dialog._updateDirtyState(dialog._currentState());
  } catch (e) {
    console.warn("[overview-extras] dirty state", e);
  }
}

/**
 * A browser or app can keep running an older copy of this file after an update (the page came
 * from its offline cache). The integration reports its version; if ours differs, say so plainly,
 * because the old copy behaves differently (for example, Save in Edit floor stays greyed out).
 */
function staleNotice(serverVersion) {
  if (!serverVersion || serverVersion === VERSION) return "";
  console.warn(`[overview-extras] this page runs v${VERSION} but the integration is v${serverVersion}: refresh`);
  return `<p class="stale" style="margin:0 0 var(--ha-space-2, 8px);padding:var(--ha-space-2, 8px) var(--ha-space-3, 12px);border-radius:var(--ha-border-radius-md, 8px);background:rgba(var(--rgb-warning-color, 255, 166, 0), 0.15);color:var(--primary-text-color);font-size:var(--ha-font-size-s, 12px);">This page is still running an older copy of Overview Extras (v${VERSION}; installed: v${serverVersion}). Refresh the page to finish updating. In the Home Assistant app: Settings → Companion app → Debugging → Reset frontend cache.</p>`;
}

/* ------------------------------------------------------------------------ */
/* Room sources inside HA's own room (area) settings dialog                  */
/* ------------------------------------------------------------------------ */
/*
 * HA's area dialog has a "related entities" panel with the room's temperature and humidity
 * sensor pickers. We add Overview Extras' source lists right below them, and save them when
 * the dialog's own Save button succeeds. Needs the integration (its websocket commands);
 * without it, or if HA changes the dialog, nothing is added and the dialog works as normal.
 */

const SOURCE_LABELS = {
  temperature: ["Temperature sources", "Averaged for the room's average temperature."],
  humidity: ["Humidity sources", "Averaged for the room's average humidity."],
  power: ["Power sources", "Totalled for the room's power."],
  presence: ["Presence sources", "The room is occupied if any of these is on."],
  lights: ["Lights", "Counted for the room's lights on."],
};

class OverviewExtrasAreaSources extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.selected = null; // {cat: [ids]} once the user changes something
  }
  set hass(hass) {
    this._hass = hass;
    this.shadowRoot.querySelectorAll("ha-selector").forEach((el) => (el.hass = hass));
  }
  async load(hass, areaId) {
    this._hass = hass;
    this.areaId = areaId;
    let data;
    try {
      data = await hass.callWS({ type: "overview_extras/area_sources", area_id: areaId });
    } catch (e) {
      this.remove(); // integration not set up, or not an admin
      return;
    }
    this._values = {};
    const cats = Object.keys(SOURCE_LABELS).filter((c) => data.candidates?.[c]?.length);
    if (!cats.length) {
      this.remove();
      return;
    }
    if (!customElements.get("ha-selector")) {
      await Promise.race([customElements.whenDefined("ha-selector"), new Promise((r) => setTimeout(r, 3000))]);
    }
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; }
        .title { font-weight: var(--ha-font-weight-medium, 500); margin: var(--ha-space-2, 8px) 0 var(--ha-space-1, 4px); color: var(--primary-text-color); }
        .description { margin: 0 0 var(--ha-space-4, 16px); color: var(--secondary-text-color); font-size: var(--ha-font-size-s, 12px); }
        ha-selector { display: block; margin-bottom: var(--ha-space-4, 16px); }
      </style>
      ${staleNotice(data.version)}
      <div class="title">Overview Extras sources</div>
      <p class="description">Everything in the room is included, and new entities join automatically. Remove any you don't want.</p>`;
    for (const cat of cats) {
      const excluded = data.excluded?.[cat] || [];
      this._values[cat] = data.candidates[cat].filter((e) => !excluded.includes(e));
      const el = document.createElement("ha-selector");
      el.hass = hass;
      el.selector = { entity: { multiple: true, include_entities: data.candidates[cat] } };
      el.value = this._values[cat];
      el.label = SOURCE_LABELS[cat][0];
      el.helper = SOURCE_LABELS[cat][1];
      el.addEventListener("value-changed", (ev) => {
        ev.stopPropagation(); // keep it away from the dialog's own handlers
        this._values[cat] = ev.detail.value || [];
        el.value = this._values[cat];
        this.selected = { ...this._values };
        markDialogDirty(this);
      });
      this.shadowRoot.appendChild(el);
    }
  }
  get pending() {
    return this.selected;
  }
  async save() {
    if (!this.selected) return;
    await this._hass.callWS({ type: "overview_extras/set_area_sources", area_id: this.areaId, selected: this.selected });
    this.selected = null;
    forgetArrangement();
  }
}
customElements.get("overview-extras-area-sources") ||
  customElements.define("overview-extras-area-sources", OverviewExtrasAreaSources);

function patchAreaDialog(cls) {
  if (!cls || cls.__enhancedAreasPatched) return;
  const proto = cls.prototype;
  const origUpdated = proto.updated;
  const origUpdate = proto._updateEntry;
  if (typeof origUpdate !== "function") return; // HA changed the dialog: leave it alone
  proto.updated = function (changed) {
    origUpdated?.call(this, changed);
    try {
      const areaId = this._params?.entry?.area_id;
      const root = this.renderRoot || this.shadowRoot;
      if (!areaId || !root) return;
      // The related-entities panel holds the temperature/humidity pickers.
      const pickers = root.querySelectorAll("ha-entity-picker");
      const anchor = pickers[pickers.length - 1];
      if (!anchor?.parentElement) return;
      let el = anchor.parentElement.querySelector("overview-extras-area-sources");
      if (el && el.areaId === areaId) {
        el.hass = this.hass;
        return;
      }
      el?.remove();
      el = document.createElement("overview-extras-area-sources");
      anchor.parentElement.appendChild(el);
      el.load(this.hass, areaId);
    } catch (e) {
      console.warn("[overview-extras] room dialog", e);
    }
  };
  proto._updateEntry = async function (...args) {
    const root = this.renderRoot || this.shadowRoot;
    const el = root?.querySelector("overview-extras-area-sources");
    const result = await origUpdate.apply(this, args);
    if (el?.selected && !this._error) {
      try {
        await el.save();
      } catch (e) {
        console.warn("[overview-extras] saving room sources failed", e);
      }
    }
    return result;
  };
  patchDirtyState(proto, "overview-extras-area-sources");
  cls.__enhancedAreasPatched = true;
}

/* ------------------------------------------------------------------------ */
/* Entities on a floor, inside HA's own floor settings dialog                */
/* ------------------------------------------------------------------------ */
/*
 * HA only ties rooms to floors. Under the floor dialog's list of rooms we add a picker for
 * entities that belong to the floor itself (stairs lights, a whole-floor thermostat...), and the
 * sources of the floor's status badges (all included by default; remove what you don't want). It saves
 * as soon as it changes, because the dialog's Save button stays disabled for changes it doesn't
 * know about. Needs the integration; without it, or if HA changes the dialog, nothing is added.
 */

class OverviewExtrasFloorEntities extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._tied = null; // [ids] once changed
    this._sources = null; // {cat: [ids]} once changed
  }
  set hass(hass) {
    this._hass = hass;
    this.shadowRoot.querySelectorAll("ha-selector").forEach((el) => (el.hass = hass));
  }
  /** What the user changed and hasn't saved yet (null if nothing). */
  get pending() {
    if (!this._tied && !this._sources) return null;
    return { tied: this._tied, sources: this._sources };
  }
  async load(hass, floorId) {
    this._hass = hass;
    this.floorId = floorId;
    let data;
    try {
      data = await hass.callWS({ type: "overview_extras/floor_sources", floor_id: floorId });
    } catch (e) {
      this.remove(); // integration not set up, or not an admin
      return;
    }
    if (!customElements.get("ha-selector")) {
      await Promise.race([customElements.whenDefined("ha-selector"), new Promise((r) => setTimeout(r, 3000))]);
    }
    this.shadowRoot.innerHTML = `
      <style>
        :host { display: block; }
        h3 { margin: var(--ha-space-4, 16px) 0 var(--ha-space-1, 4px); font-size: var(--ha-font-size-l, 16px); font-weight: var(--ha-font-weight-medium, 500); color: var(--primary-text-color); }
        .description { margin: 0 0 var(--ha-space-2, 8px); color: var(--secondary-text-color); font-size: var(--ha-font-size-s, 12px); }
        ha-selector { display: block; margin-bottom: var(--ha-space-4, 16px); }
      </style>
      ${staleNotice(data.version)}
      <h3>Entities on this floor</h3>
      <p class="description">For things that belong to the whole floor rather than one room. Shown under this floor on the Overview, after its rooms.</p>
      <div class="tied"></div>
      <h3>Floor status sources</h3>
      <p class="description">The floor's status badges on the Overview use every matching sensor on the floor, and new ones join automatically. Remove any you don't want.</p>
      <div class="sources"></div>`;
    this.shadowRoot.querySelector(".tied").appendChild(
      this._selector({ entity: { multiple: true } }, data.floor_entities || [], "Entities", "", (value) => {
        this._tied = value;
      })
    );
    const box = this.shadowRoot.querySelector(".sources");
    const cats = Object.keys(SOURCE_LABELS).filter((c) => data.candidates?.[c]?.length);
    if (!cats.length) {
      box.innerHTML = `<p class="description">Nothing yet: no presence, temperature, humidity, power or light entities in this floor's rooms.</p>`;
      return;
    }
    const selected = {};
    for (const cat of cats) {
      const removed = data.excluded?.[cat] || [];
      selected[cat] = data.candidates[cat].filter((e) => !removed.includes(e));
      const helper = SOURCE_LABELS[cat][1].replace("room", "floor");
      box.appendChild(
        this._selector({ entity: { multiple: true, include_entities: data.candidates[cat] } }, selected[cat], SOURCE_LABELS[cat][0], helper, (value) => {
          selected[cat] = value;
          this._sources = { ...selected };
        })
      );
    }
  }
  _selector(selector, value, label, helper, onChange) {
    const el = document.createElement("ha-selector");
    el.hass = this._hass;
    el.selector = selector;
    el.value = value;
    el.label = label;
    el.required = false; // an empty list is fine; HA otherwise marks the picker with a *
    if (helper) el.helper = helper;
    el.addEventListener("value-changed", (ev) => {
      ev.stopPropagation(); // keep it away from the dialog's own handlers
      el.value = ev.detail.value || [];
      onChange(el.value);
      markDialogDirty(this); // enables the dialog's Save
    });
    return el;
  }
  /** Called after the dialog's own Save succeeds. Sources first, so newly tied sensors join them. */
  async save() {
    if (this._sources) {
      await this._hass.callWS({ type: "overview_extras/set_floor_sources", floor_id: this.floorId, selected: this._sources });
    }
    if (this._tied) {
      await this._hass.callWS({ type: "overview_extras/set_floor_entities", floor_id: this.floorId, entity_ids: this._tied });
    }
    this._tied = this._sources = null;
    forgetArrangement();
  }
}
customElements.get("overview-extras-floor-entities") ||
  customElements.define("overview-extras-floor-entities", OverviewExtrasFloorEntities);

function patchFloorDialog(cls) {
  if (!cls || cls.__enhancedAreasPatched) return;
  const proto = cls.prototype;
  const origUpdated = proto.updated;
  proto.updated = function (changed) {
    origUpdated?.call(this, changed);
    try {
      const floorId = this._params?.entry?.floor_id; // existing floors only
      const root = this.renderRoot || this.shadowRoot;
      if (!root) return;
      let el = root.querySelector("overview-extras-floor-entities");
      if (!floorId) return el?.remove();
      const anchor = root.querySelector("ha-area-picker");
      if (!anchor?.parentElement) return;
      if (el && el.floorId === floorId) {
        el.hass = this.hass;
        return;
      }
      el?.remove();
      el = document.createElement("overview-extras-floor-entities");
      anchor.after(el);
      el.load(this.hass, floorId);
    } catch (e) {
      console.warn("[overview-extras] floor dialog", e);
    }
  };
  const origUpdate = proto._updateEntry;
  if (typeof origUpdate === "function") {
    proto._updateEntry = async function (...args) {
      const el = oePanel(this, "overview-extras-floor-entities");
      const pending = el?.pending;
      const result = await origUpdate.apply(this, args);
      if (pending && !this._error) {
        try {
          await el.save();
        } catch (e) {
          console.warn("[overview-extras] saving floor settings failed", e);
        }
      }
      return result;
    };
  }
  patchDirtyState(proto, "overview-extras-floor-entities");
  cls.__enhancedAreasPatched = true;
}

(function installHooks() {
  if (window.__enhancedAreasHooked) {
    // An older copy of this file got here first (the page came from the browser's or app's cache
    // after an update, and HA then loaded the new version too). The older copy stays in charge
    // until a refresh, so ask for one.
    if (window.__overviewExtrasVersion !== VERSION && !window.__overviewExtrasRefreshAsked) {
      window.__overviewExtrasRefreshAsked = true;
      console.warn(`[overview-extras] v${window.__overviewExtrasVersion || "older"} is running; refresh to use v${VERSION}`);
      const notify = () =>
        document.querySelector("home-assistant")?.dispatchEvent(
          new CustomEvent("hass-notification", {
            detail: { message: `Overview Extras was updated to v${VERSION}. Refresh the page to finish updating.`, duration: 15000 },
            bubbles: true,
            composed: true,
          })
        );
      setTimeout(notify, 3000);
    }
    return;
  }
  window.__enhancedAreasHooked = true;
  window.__overviewExtrasVersion = VERSION;
  const AREA_DIALOG = "dialog-area-registry-detail";
  const FLOOR_DIALOG = "dialog-floor-registry-detail";
  const registry = window.customElements;
  const origDefine = registry.define;
  registry.define = function (name, cls, options) {
    if (VIEW_TRANSFORMS[name]) patchStrategyClass(name, cls);
    if (name === AREA_DIALOG) patchAreaDialog(cls);
    if (name === FLOOR_DIALOG) patchFloorDialog(cls);
    return origDefine.call(this, name, cls, options);
  };
  // In case HA loaded them before us.
  for (const name of Object.keys(VIEW_TRANSFORMS)) patchStrategyClass(name, registry.get(name));
  patchAreaDialog(registry.get(AREA_DIALOG));
  patchFloorDialog(registry.get(FLOOR_DIALOG));
})();

/** What HA's built-in `home` dashboard strategy produces; only used if it isn't loaded yet. */
function fallbackHomeDashboard(hass, favorite_entities) {
  const areas = Object.values(hass.areas || {}).map((a) => ({
    title: a.name,
    path: `areas-${a.area_id}`,
    subview: true,
    strategy: { type: "home-area", area: a.area_id },
  }));
  return {
    views: [
      { icon: "mdi:home", path: "overview", strategy: { type: "home-overview", favorite_entities } },
      ...areas,
      { title: hass.localize?.("ui.panel.lovelace.strategy.home.media_players") || "Media players", path: "media-players", subview: true, strategy: { type: "home-media-players" }, icon: "mdi:play-box-multiple" },
      { title: hass.localize?.("ui.panel.lovelace.strategy.home.devices") || "Devices", path: "other-devices", subview: true, strategy: { type: "home-other-devices" }, icon: "mdi:devices" },
    ],
  };
}

class EnhancedHomeStrategy extends HTMLElement {
  /**
   * The built-in Overview, with extras. config: {
   *   favorite_entities?, power_exclude[], exclude_entities[], area_strip (default true),
   *   card: { show_lights, show_openings, show_media, show_climate, show_locks, show_glow, badges[], max_badges, ... }
   * }
   */
  static async generate(config, hass) {
    const cfg = config || {};
    const opts = {
      card: cfg.card || {},
      power_exclude: cfg.power_exclude || [],
      exclude_entities: cfg.exclude_entities || [],
      area_strip: cfg.area_strip,
    };

    // Same favourites as the real Overview ("Edit Overview page" dialog stores them here).
    let favorite_entities = cfg.favorite_entities;
    if (favorite_entities === undefined) {
      try {
        const r = await hass.callWS({ type: "frontend/get_system_data", key: "home" });
        favorite_entities = (r && "value" in r ? r.value : r)?.favorite_entities;
      } catch (e) {
        /* older HA or no data */
      }
    }

    const Builtin = customElements.get("home-dashboard-strategy");
    let dash;
    try {
      dash = Builtin?.generate ? await Builtin.generate({ type: "home", favorite_entities }, hass) : null;
    } catch (e) {
      dash = null;
    }
    if (!dash?.views) dash = fallbackHomeDashboard(hass, favorite_entities);

    const views = dash.views.map((v) =>
      v.strategy && typeof v.strategy.type === "string" && v.strategy.type.startsWith("home-")
        ? { ...v, strategy: { ...v.strategy, [MARKER]: opts } }
        : v
    );
    if (Array.isArray(cfg.extra_views)) views.push(...cfg.extra_views);
    return { ...dash, title: cfg.title ?? dash.title, views };
  }

  static getCreateSuggestions() {
    return { title: "Overview Extras", icon: "mdi:home-plus" };
  }
}

/* ------------------------------------------------------------------------ */
/* Registration                                                              */
/* ------------------------------------------------------------------------ */

const define = (name, cls) => {
  if (!customElements.get(name)) customElements.define(name, cls);
};
define("enhanced-area-card", EnhancedAreaCard);
define("enhanced-compact-area", EnhancedCompactArea);
define("enhanced-home-summary-card", EnhancedHomeSummaryCard);
define("ll-strategy-dashboard-enhanced-areas", EnhancedAreasStrategy);
define("ll-strategy-dashboard-overview-extras", EnhancedHomeStrategy);

// Shows both in "Add dashboard → Community dashboards" (HA 2026.5+).
window.customStrategies = window.customStrategies || [];
for (const s of [
  { type: "overview-extras", strategyType: "dashboard", name: "Overview Extras (built-in Overview + extras)", description: "The built-in Overview, kept in sync with Home Assistant, with richer room cards." },
  { type: "enhanced-areas", strategyType: "dashboard", name: "Enhanced Areas (standalone)", description: "Self-contained area dashboard with rich room cards." },
]) {
  if (!window.customStrategies.some((x) => x.type === s.type)) window.customStrategies.push({ documentationURL: undefined, ...s });
}

window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === "enhanced-area-card")) {
  window.customCards.push(
    {
      type: "enhanced-area-card",
      name: "Enhanced Area Card",
      description: "Room card showing lights on, presence, total power, climate, open doors/windows and media.",
      preview: true,
    },
    {
      type: "enhanced-home-summary-card",
      name: "Enhanced Home Summary",
      description: "Whole-home strip: lights on, occupied rooms, total power, open doors/windows.",
    }
  );
}

// Keep lights on: an admin's browser gives the light automations their force helpers as soon
// as it loads, on any page (not just room pages).
(() => {
  if (globalOptions()?.card?.keep_on === false) return;
  let tries = 0;
  const kick = () => {
    const hass = document.querySelector("home-assistant")?.hass;
    if (hass?.user && hass.areas && hass.states) {
      if (hass.user.is_admin) keepOn.load(hass, true);
    } else if (++tries < 60) setTimeout(kick, 2000);
  };
  setTimeout(kick, 3000);
})();

console.info(`%c OVERVIEW-EXTRAS %c v${VERSION} `, "background:#f2a20c;color:#000;font-weight:700", "background:#333;color:#fff");

// Exposed for tests.
export { summarize, entitiesForArea, areaIndex, stripPlaceName, arrangeRoomPage, enhanceFloors, roomModels, EnhancedAreasStrategy, EnhancedHomeStrategy, fmtPower, VERSION };
