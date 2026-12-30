# Overview Extras

This adds richer room cards to Home Assistant's **built-in Overview**. You don't need a new dashboard or any YAML.

It doesn't replace or copy the Overview. Home Assistant still builds its own Overview as normal, and this adds extras on top. When Home Assistant updates the Overview, you get those updates automatically.

![Overview with extras](screenshots/existing-overview-injected.png)

## What it adds

| On each room card | How it shows |
|---|---|
| Lights on | An amber glow around the card, plus a 💡 badge with a count. Tap the badge to turn the room's lights off. |
| Presence | The card's presence icon also reacts to `occupancy` and `presence` sensors, not just `motion`. |
| Total room power | The summed power of the room's `power` sensors, on the card's sensor line. |
| Open doors, windows or garage | 🚪 badge with a count. |
| Unlocked locks | 🔓 badge. |
| Media playing | ▶ badge. Tap it for the player. |
| Heating or cooling | 🔥 or ❄ badge. |
| Leak, smoke, gas or CO | Red ⚠ badge. |

Each **room page** also gets a status strip at the top. For example: "2/3 on · Occupied (or Clear · 12m ago) · 186 W · → 20° · Window · Planet Earth III · ⚠ Leak · 🪫 1".

On **room pages**, device names leave out the room's name, so "Kitchen Ceiling Light" shows as "Ceiling Light" in the Kitchen. Names written without spaces count too: "LivingRoomLamp" and "living_room_lamp" become "Lamp" in the Living Room. It only removes whole words, so "Kitchenette" stays. Device section headings get the same treatment.

### Rearranging a room page

Admins get a **Rearrange** button at the top of each room page. It opens a list of the page's sections (Lights, Climate, each device...) and the devices in them. Drag them by the handle, or use the arrows, then press **Save**. The page reloads in the new order, and everyone sees it. **Reset** goes back to Home Assistant's own order. Anything new that turns up in the room later is added after the things you've arranged.

### Floors

Each floor's heading on the Overview gets status badges for the whole floor: presence (occupied if any room on it is), average temperature and humidity, lights on (only while any are) and total power. They come from these entities, which you can also use in automations:

- `binary_sensor.overview_extras_floor_<floor>_presence`
- `sensor.overview_extras_floor_<floor>_temperature`, `..._humidity`, `..._power`, `..._lights`

Like room sources, every matching sensor on the floor is included automatically, and new ones join on their own. To leave some out (say a motion sensor the cat keeps setting off), open the floor's settings (Edit floor) and remove them under **Floor status sources**, or use Configure → **Floors**. Removing a sensor from a floor doesn't remove it from its room.

Home Assistant only ties *rooms* to floors. Overview Extras also lets you tie **entities** straight to a floor, for things that belong to the whole floor rather than one room, such as a stairs light or a whole-floor thermostat. Open the floor's settings (Settings → Areas, labels & zones → the floor's ⋮ → **Edit floor**) and pick them under **Entities on this floor**, then press the dialog's **Save**. You can also use Configure → **Floors**. They're shown under the floor on the Overview, after its rooms, and they count towards the floor's status badges. A floor with no rooms gets a section of its own.

Everything populates from your areas, devices and entities. An entity belongs to a room if it, or its device, is assigned to that area. Hidden, diagnostic and config entities are ignored.

## Install

1. In HACS, open ⋮ → **Custom repositories**. Add `https://github.com/GarbledMess/ha-overview-extras` with type **Integration**.
2. Install **Overview Extras** and restart Home Assistant.
3. Go to Settings → Devices & services → **Add integration** → **Overview Extras** → Submit.
4. Refresh your browser and the mobile app.

To remove it, delete the integration under Devices & services.

## Settings

Go to Settings → Devices & services → Overview Extras → **Configure**. It has three screens: **Room sources**, **Floors** and **General settings**. Press **Save and close** when you're done, then refresh the browser or app.

### Room sources

Open the room's own settings (the pencil on a room page, or Settings → Areas → room → ⚙). The source lists sit right under HA's temperature and humidity sensor pickers and save with the dialog's Save button. You can also use Configure → Room sources. Each room has these sources:

| Source | Used as |
|---|---|
| Temperature | Averaged |
| Humidity | Averaged |
| Power | Totalled |
| Presence (occupancy, presence or motion) | Occupied if any is on |
| Lights | Counted |

Everything in the room is ticked by default, and new entities you add to the room are included automatically. Untick any you don't want, such as a sensor next to a radiator, or a smart plug that's already counted by a circuit meter.

Each room also gets real entities built from those sources, which you can use in automations and history graphs:

- `sensor.overview_extras_<room>_temperature`: average temperature
- `sensor.overview_extras_<room>_humidity`: average humidity
- `sensor.overview_extras_<room>_power`: total power, in W
- `sensor.overview_extras_<room>_lights`: number of lights on
- `binary_sensor.overview_extras_<room>_presence`: occupancy

The average temperature and humidity are set as the room's own temperature and humidity sensors, so HA's room card shows the average. This only happens in rooms where you haven't already picked a sensor in the room's settings, and you can switch it off in General settings. Removing the integration gives the rooms back their setting.

These entities are deliberately not assigned to the room, so they never count themselves.

### General settings

- Glow room cards when lights are on
- Show total room power
- Use occupancy and presence sensors for the presence icon
- Status strip at the top of room pages
- Leave the room's name out of device names on room pages
- Rearrange button on room pages
- Status badges on each floor of the Overview
- Use the room averages as each room's temperature and humidity
- Which badges to show, and the maximum per card (room tiles are small, so the default is 3)
- Present / Empty labelling on room pages with LD2410 Tuner radars
- "Keep lights on" for a set time on room pages
- Entities to ignore completely

## Labelling rooms for LD2410 Tuner

If [LD2410 Tuner](https://github.com/GarbledMess/ld2410_tuner) 1.47.0 or later is installed, rooms with its recording radars can be labelled **Present** or **Empty**. The tuner uses these labels to learn the radars' thresholds.

On a room's page (tap into the room), a duration picker and Present / Empty buttons sit at the top, under the status strip. Room cards on the Overview are unchanged. While a label runs, its button lights up with a countdown.

Pick a duration, then press Present or Empty:

- **1m to 1h** labels the room from now for that long. Pressing the lit button stops it early; pressing the other button replaces what's left of it.
- **−1m to −1h** labels the last few minutes, such as "the room was empty for the last 5 minutes". A running label keeps running.

The duration you pick is remembered in that browser. Who may label is set in LD2410 Tuner under Configure → **Labelling from room pages**: admins only (the default), everyone, or admins plus users you choose.

Without the tuner, with an older tuner, in rooms without its radars, or for users the tuner doesn't allow, nothing is shown. Turn it off under General settings.

## Keeping lights on for a set time

Rooms run by the Unified light blueprint (`unified_presence_day_night_light_control.yaml`) that have at least one **Force-On Entity** (an input_boolean or switch helper) get a time picker and a **Keep lights on** button on their room page.

Pressing it turns the room's Force-On helpers on. The blueprint then keeps the lights on and makes no automatic offs. When the time is up, Overview Extras turns the helpers back off, and the room goes back to presence control: an empty room turns off after its usual timeout. While the lights are held, the button counts down. Press it again to stop early.

- The rooms come from the blueprint automations: a room is the room its lights are in. Several automations in one room, such as lights and a plug, share the button.
- If a tag, a person or the blueprint's midnight reset turns the helpers off first, the timer is dropped and won't turn off a later force-on.
- Helpers turned on some other way show as **Lights forced on**. Pressing the button turns them off.
- LD2410 Tuner isn't told: holding a light on says nothing about presence.
- For automations, use the action `overview_extras.keep_lights_on` with `area_id` and `minutes` (0 stops it).

**Force helpers are added for you.** Any Unified light automation missing a force-on or force-off entity gets input_boolean helpers, such as `input_boolean.office_light_force_on` ("Office Light Force On") and `input_boolean.office_light_force_off`. They appear under Settings → Helpers in the **Lights** category with the labels **Lights** and **Overview** (your own matching labels and category, such as "Lighting", are used if you have them), are placed in the room, and are added to the automation through the automation editor. This happens in the background the next time an admin opens Home Assistant in a browser or the app. Force entities an automation already has, such as your own input_booleans, are kept. Switches added by version 0.8.1 are replaced with helpers and removed. Only hand-written automations with no `id` are left alone. Turn the whole feature off under General settings.

## Extras for custom dashboards

Once installed, these are also available everywhere:

- `strategy: type: custom:overview-extras`: a separate dashboard that is the built-in Overview plus extras. It's also listed under Add dashboard → Community dashboards on HA 2026.5 and later.
- `strategy: type: custom:enhanced-areas`: a fully self-contained area dashboard that doesn't depend on HA internals. It includes a whole-home summary, floors of large room cards, a page per room, and unassigned entities.
- Cards: `custom:enhanced-area-card` (with `area:`) and `custom:enhanced-home-summary-card`.

## How it works

- The integration serves `overview-extras.js` and registers it as a frontend extra module. That means it loads on every page, including the built-in Overview, which never loads dashboard resources. Your settings are passed in the module's URL.
- The Overview is built by HA's `home` strategies. The module hooks HA's `home-overview` and `home-area` view strategies as they load, and post-processes their output:
  - Each built-in `area` card is wrapped by `enhanced-area-card`. The wrapper renders the **real built-in card**, with power added to its sensor classes and occupancy and presence added to its alert classes, plus the badge overlay and glow.
  - Room pages get the status strip.
- If a future HA release renames those internals, nothing is changed and you get the plain Overview. It never breaks it.

Tested against Home Assistant 2026.2. Version 0.7.0's room page and floor changes were checked against the frontend shipped with 2026.12 (build 20261125.4). The integration tests run against HA 2026.2.3 and cover setup, page injection, settings, room sources, averages, automatic pickup of new entities and removal. The frontend was checked against build 20260128.

## Development

- `tests/`: pytest-homeassistant-custom-component tests for setup, injection into the page, the options flow and unload. Run them with `pytest`.
- `test/harness.html`: a mock HA for the frontend. Open it via a local web server with `?mode=global|injected|area|standalone`.
