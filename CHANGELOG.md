# Changelog

## 0.8.2

- **One kind of force entity: real helpers.** Light automations missing a force-on or force-off entity now get input_boolean helpers, such as `input_boolean.office_light_force_on` ("Office Light Force On") and `input_boolean.office_light_force_off`. They show under Settings → Helpers, are put in the room, and you can rename or edit them like any other helper. An admin's browser adds them as soon as it opens Home Assistant (any page), and saves the automation through the automation editor, so nothing is needed from you.
- **The switches 0.8.1 added are swapped out.** Each automation using `switch.<room>_light_force_on` / `_off` from Overview Extras gets the matching helper in its place, and the switch is removed once no automation uses it. Rooms with one of your own helpers and one of those switches keep your helper and get a new helper for the other kind. Overview Extras no longer creates switches or edits automations.yaml itself.
- If a helper with the expected name already exists, it's reused rather than duplicated.
- **Labels and a category on the helpers.** They get the labels **Lights** and **Overview**, and the **Lights** category on the Helpers page. Labels and categories you already have are used when the name matches (any capitalisation; "Light" or "Lighting" count as Lights, "Overview Extras" as Overview), and new ones are made only when nothing matches. Labels a helper already has are kept.

**After updating:** restart Home Assistant, then refresh the browser or app as an admin.

## 0.8.1

- **Fixed: no Keep lights on buttons on Home Assistant 2026.12.** Home Assistant 2026.12 moved where an automation keeps its blueprint inputs, so Overview Extras found no light automations, and showed no buttons and added nothing. It now reads both the old and the new place.
- **Force entities come from Overview Extras.** Light automations missing a force-on or force-off entity now get the integration's own switches, such as `switch.office_light_force_on` ("Office Light Force On") and `switch.office_light_force_off`. These replace the input_boolean helpers that 0.8.0 tried to create. The switches are put in the room. They're added to the automation's Force-On and Force-Off Entities in automations.yaml, the same way the automation editor saves, and the automation is reloaded. A notification lists what was changed. This happens when Home Assistant starts and whenever automations are reloaded, without needing a browser open. Force entities an automation already has are left as they are.
- **If Save in Edit floor is still greyed out after updating, refresh the page.** The 0.7.2 fix is in the new copy of Overview Extras' script, but a browser or the Home Assistant app can keep running the old copy from its offline cache. Overview Extras now spots this: you get a "refresh the page" message, and Edit floor and room settings show a note until you do. In the Home Assistant app, use Settings → Companion app → Debugging → Reset frontend cache.
- **Security and efficiency tidy-up** from a code review (nothing changes in how it looks or works):
  - A room picture's address is now escaped properly inside the room card's style, so an odd picture URL can't break the card's styling.
  - The settings commands used by the room, floor and Rearrange dialogs (admin-only, as before) now reject rooms and floors that don't exist, and "Entities on this floor" only accepts valid entity ids.
  - Rebuilding the room and floor summary entities scans the entity registry once instead of twice per platform.

**After updating:** restart Home Assistant, then refresh the browser or app.

## 0.8.0

- **Keep lights on for a set time.** Rooms run by the Unified light blueprint that have a Force-On helper get a time picker (15m to 8h) and a **Keep lights on** button at the top of their room page, next to the Present / Empty buttons. Pressing it turns the room's Force-On helper on, and Overview Extras turns it back off when the time is up. While it's held, the blueprint keeps the lights on and makes no automatic offs. Afterwards the room goes back to presence control.
  - It uses the helpers you already have, so there's nothing new to create or pick. Rooms are found from the blueprint automations, by the room their lights are in.
  - While the lights are held, the button shows the time left. Press it again to stop early. If the helper was turned on some other way (a tag or the dashboard), the button reads **Lights forced on**, and pressing it turns the helper off.
  - If something else turns the helper off first (a Neutral tag, a person, or the blueprint's midnight reset), the timer is dropped. It won't turn off a later force-on.
  - End times survive restarts.
  - LD2410 Tuner isn't told about it: holding a light on says nothing about presence.
  - **Helpers are created for you.** Any Unified light automation missing a force-on or force-off helper gets them automatically: `input_boolean.<room>_light_force_on` and `input_boolean.<room>_light_force_off`, with friendly names like "Office Light Force On". They're added to the automation the same way saving it in the automation editor does. This happens the next time an admin opens Home Assistant in a browser or the app. Helpers that already have those names are reused, so the automations in one room share one pair. Every automation made in the UI is covered. Only hand-written automations with no `id` are left alone, because the editor can't save those either.
  - New action `overview_extras.keep_lights_on` (room, minutes; 0 stops it) for your own automations. Turn the control off under General settings.

**After updating:** restart Home Assistant, then refresh the browser or app.

## 0.7.2

- **Fixed: Configure → Floors showed an empty dialog** on Home Assistant 2026.12. The floor is now picked from a dropdown, and the next screen (entities on the floor and its status sources) works as before.
- **Fixed: Edit floor couldn't be saved.** On Home Assistant 2026.12 the dialog's Save button stayed greyed out when you only changed Overview Extras' fields. Changing "Entities on this floor" or "Floor status sources" now enables Save, and pressing it saves them. The room dialog's source lists had the same problem and are fixed too.
- The "Entities on this floor" picker in Edit floor no longer shows a "required" star.

**After updating:** restart Home Assistant, then refresh the browser or app.

## 0.7.1

- **Integration icon.** Overview Extras now has its own icon in Settings → Devices & services (Home Assistant 2026.3 and later).

**After updating:** restart Home Assistant, then refresh the browser or app.

## 0.7.0

- **Shorter names on room pages.** The room's name is left out of device names and device section headings, so "Kitchen Ceiling Light" shows as "Ceiling Light" in the Kitchen, and "LivingRoomLamp" as "Lamp" in the Living Room. Turn it off under General settings.
- **Rearrange room pages.** Admins get a **Rearrange** button at the top of each room page: drag sections and devices into the order you want and press Save. It's saved in Home Assistant, so it sticks across reloads and devices. **Reset** goes back to the built-in order.
- **Entities on floors.** Tie entities straight to a floor, in the floor's own settings (Edit floor → **Entities on this floor**) or Configure → **Floors**. They show under the floor on the Overview, after its rooms.
- **Floor status badges.** Each floor's heading on the Overview shows presence, average temperature and humidity, lights on and total power for the whole floor. Every matching sensor on the floor is included automatically (new ones too). Remove any you don't want in the floor's settings (Edit floor → **Floor status sources**) or Configure → **Floors**. New entities: `binary_sensor.overview_extras_floor_<floor>_presence` and `sensor.overview_extras_floor_<floor>_{temperature,humidity,power,lights}`.
- New settings under General settings for all of the above (all on by default).

**After updating:** restart Home Assistant, then refresh the browser or app.

## 0.6.0

- **Label rooms for LD2410 Tuner.** If [LD2410 Tuner](https://github.com/GarbledMess/ld2410_tuner) 1.47.0 or later is installed, rooms with its recording radars can be labelled **Present** or **Empty**:
  - **Room pages** (tap into the room) show a duration picker and Present / Empty buttons at the top, under the status strip, or on their own if the strip is off. Room cards on the Overview are unchanged.
  - Positive durations (1m to 1h) label from now. Negative ones (−1m to −1h) label the last few minutes.
  - While a label runs, its button lights up with a countdown. Tap it with a positive duration to stop a running label early. Pressing the other button replaces what's left of it.
  - The chosen duration is remembered per browser.
- Who can use it (admins only, everyone, or admins plus chosen users) is set in LD2410 Tuner: Configure → **Labelling from room pages**.
- Without the tuner, with an older tuner, in rooms without its radars, or for users the tuner doesn't allow, nothing changes.
- New setting: Configure → General settings → **Present / Empty labelling on room pages with LD2410 Tuner radars** (on by default).

**After updating:** restart Home Assistant, then refresh the browser or app.

## 0.5.1

- **Far fewer state changes and database writes.** The room average and total-power sensors now update at most every 30 seconds, combining everything in between. A power plug reporting every second used to mean a write every second; now it's at most 2 a minute. Values are rounded (temperature to 0.1, humidity and power to whole numbers), so steady readings don't write at all. Occupancy and lights still update instantly.
- New setting: Configure → General settings → **How often room averages and power totals update** (5–600 s, default 30).

**After updating:** restart Home Assistant.

## 0.5.0

- **Room sources in HA's own room settings.** Open a room → ⋮/pencil → Edit area. Under the temperature and humidity sensor pickers there are now lists for temperature, humidity, power and presence sources, plus lights, and they save with the dialog's Save button. Everything is included by default and new entities join automatically. Configure → Room sources still works too.

**After updating:** restart Home Assistant, then refresh the browser or app.

## 0.4.0

### Per-room sources with averages

- **Configure → Room sources**: pick a room and choose which entities feed its temperature, humidity, power, presence and lights. Everything is ticked by default, and new entities added to the room are included automatically. Untick anything you don't want.
- **New per-room entities**: average temperature, average humidity, total power, lights on, and occupancy. The averages become the room's own temperature and humidity sensors, so HA's room card shows them. Rooms where you already picked a sensor keep your choice.
- Room cards, badges and the room page strip all use the chosen sources.
- The global "power sensors to exclude" setting is replaced by per-room power sources.

**After updating:** restart Home Assistant, then refresh the browser or app.

## 0.3.2

- Fixed room cards overlapping on the built-in Overview (especially on mobile).

## 0.3.1

- Restyled to match Home Assistant: HA badge and tile styles, HA state colours and icons.

## 0.3.0

- First release as a HACS integration that adds extras to the built-in Overview, with settings in the UI.
