# Changelog

## 0.1.5 (2026-12-15)
- New logo, shown in the README, the docs and a header at the top of the settings page (version, guide, GitHub, report a problem). `supports-hap` keyword for the Homebridge UI.

## 0.1.4 (2026-12-12)

- The *Car controls* switches showed twice on the settings page: in the card at the top and again
  in the form below it. They're now only in the card at the top (`readOnly` and `groupGuard` still
  work in `config.json` as before).

## 0.1.3 (2026-12-12)

- **Read-only mode.** A new *Car controls* card at the top of the settings page has one switch,
  **Allow car controls from Apple Home** (`readOnly` in `config.json`). Off: every tile still shows
  the car's state, but the control characteristics lose their write permission, so no tap, Siri
  request, scene or automation can reach the car, and the plugin refuses any command that still
  arrives. Find is hidden while controls are off. Turning them back on restores the tiles as they
  were.
- **Whole-home commands are ignored** (`groupGuard`, on by default). Siri's "turn on everything" (or
  a misheard request) switched on Find, Windows Vent and Sunroof Tilt together with every other
  switch in the Home. Each car command now waits 1 s; when two or more car tiles get one at the
  same moment, none is sent and the log says why. One tile at a time is never affected.
- **Clearer `0x44` message.** Still `0x44` right after a fresh login no longer claims the account
  isn't authorised on the T-Box. An account the CarLinko app could still use was refused from
  OpenLinko until it had been used in the app once, so the message now says to do that, and that
  the account may not be allowed only if the app is refused too.

## 0.1.2 (2026-12-06)

- **`0x44` "No operation permission" on a stale token is fixed by itself.** After some days,
  OpenLinko's CarLinko token still reads fine but the car refuses commands with `0x44`, and
  OpenLinko only logs in again on an expired token (OpenLinko #26). The plugin now asks OpenLinko
  for one fresh login (its `/api/relogin`, the dashboard's "try now", guarded and capped per hour by
  OpenLinko) and resends the command once. Nothing was actuated on `0x44`, so a resend can't double
  a command. Still `0x44` after the fresh login: the log says the account isn't authorised on the
  T-Box, and the plugin doesn't log in again for 10 minutes (the same after a failed login).
  The plugin still never talks to CarLinko.

## 0.1.1 (2026-12-02)

No changes to the plugin itself. Releases are now published by GitHub Actions through npm
Trusted Publishing, so the npm page shows provenance: which commit and workflow built the
package. Nothing to do when updating.

## 0.1.0 (2026-11-20)

First release.

- Lock / unlock, with drive battery level, charging state and low-battery alert
- A/C on/off and set temperature (car's own range and step)
- Find car (horn + lights)
- Windows: open/close-all tile, Windows Vent switch, four window status sensors
- Sunroof: open/close tile and Sunroof Tilt switch (the Tiggo 7's 0x07 "open" reading understood)
- Charging sensor; power liftgate
- Doors contact sensor
- "Car at home" occupancy sensor from OpenLinko's car location + a home geofence
- Tiles created only for what the car supports (from OpenLinko `/api/controls`)
- Live updates over OpenLinko `/api/stream`, with fallback polling
- Works with password-protected OpenLinko dashboards
- Settings page: OpenLinko IP/port/HTTPS/password with a "Test connection" button, and a map for
  the home location (click, drag, paste coordinates or a Google/Apple Maps link, or use the car's
  current position). Map tiles follow the OSMF Tile Usage Policy: loaded by the browser with the
  page's origin as Referer, only what's on screen, the OpenStreetMap credit always on the map
- Engine start deliberately not exposed (command allow-list)
- Refusals explained in plain words (result-byte meanings from the CarLinko app), e.g. "a door is
  open (0x21)"; duplicate commands from Home are not re-sent, and a queued command is replaced by a
  newer one from the same tile

### Also in 0.1.0
Fixes from the first evening of driving with the plugin (Tiggo 7 CSH, 2026-11-20).

- **Lock notifications said the opposite** ("was unlocked" when the car locked itself). The lock
  now tells Home its target state before its current state, as the liftgate already did, so Home
  never sees a lock "in progress the other way". The window and sunroof tiles do the same.
- A request Home sends twice is still sent to the car once, and the log now says so (*"already on
  its way, not sent again"*) instead of looking like two commands.
- New option **Log what Home shows** (`logStates`, off by default): one log line per change of a
  tile's state, to compare with the phone's notifications.
- The car-at-home sensor checks OpenLinko's position every 30 s (was 60 s).
