"""Constants for Overview Extras."""

DOMAIN = "overview_extras"
VERSION = "0.8.2"

URL_BASE = "/overview_extras"
JS_FILE = "overview-extras.js"

CONF_SHOW_GLOW = "show_glow"
CONF_SHOW_POWER = "show_power"
CONF_SHOW_PRESENCE = "show_presence"
CONF_AREA_STRIP = "area_strip"
CONF_BADGES = "badges"
CONF_MAX_BADGES = "max_badges"
CONF_POWER_EXCLUDE = "power_exclude"
CONF_EXCLUDE_ENTITIES = "exclude_entities"
# Present/Empty buttons on room cards, for rooms with LD2410 Tuner radars (needs that integration).
CONF_QUICK_LABELS = "quick_labels"

BADGE_OPTIONS = [
    "lights",
    "alerts",
    "openings",
    "locks",
    "media",
    "climate",
    "fans",
    "covers",
    "battery",
]
DEFAULT_BADGES = ["lights", "alerts", "openings", "locks", "media", "climate"]
DEFAULT_MAX_BADGES = 3

# Per-room sources. Options store what was *removed* per room and category, so anything
# new that appears in a room is included automatically.
CONF_SOURCES_EXCLUDED = "sources_excluded"
CONF_SET_PRIMARY = "set_primary"

CATEGORIES = ["temperature", "humidity", "power", "presence", "lights"]
PRESENCE_CLASSES = {"occupancy", "presence", "motion"}
POWER_FACTORS = {"mW": 0.001, "W": 1.0, "kW": 1000.0, "MW": 1_000_000.0}

PLATFORMS = ["sensor", "binary_sensor", "switch"]

CONF_UPDATE_INTERVAL = "update_interval"
DEFAULT_UPDATE_INTERVAL = 30  # seconds between updates of the averaged/totalled room sensors

# Room pages: drop the room's name from device names ("Kitchen Light" -> "Light").
CONF_STRIP_NAMES = "strip_names"
# Room pages: a Rearrange button for the order of sections and devices (admins only).
CONF_ARRANGE = "arrange"
# Entities tied straight to a floor (HA itself only ties areas to floors): {floor_id: [entity_id]}.
CONF_FLOOR_ENTITIES = "floor_entities"
# Overview: status badges on each floor's heading (presence, average temperature...).
CONF_FLOOR_STATUS = "floor_status"
# Per-floor sources for the floor summaries, like rooms: only what was *removed* is stored,
# so everything on the floor is included automatically. {floor_id: {category: [entity_id]}}
CONF_FLOOR_SOURCES_EXCLUDED = "floor_sources_excluded"

# Saved device order per room, in .storage (changes often; doesn't need a reload).
LAYOUT_STORAGE_KEY = f"{DOMAIN}.layout"
LAYOUT_STORAGE_VERSION = 1

# Room pages: "Keep lights on" for a set time, through the room's Unified light force-on helpers.
CONF_KEEP_ON = "keep_on"
KEEP_ON_STORAGE_KEY = f"{DOMAIN}.keep_on"
KEEP_ON_STORAGE_VERSION = 1
MAX_KEEP_ON_MINUTES = 24 * 60
# The light blueprint whose Force-On Entities the control turns on (matched on the file name).
LIGHT_BLUEPRINT = "unified_presence_day_night_light_control.yaml"
