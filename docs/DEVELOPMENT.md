# Development

## Layout

| Path | What |
|---|---|
| `src/index.ts` | registers the `OpenLinko` platform |
| `src/platform.ts` | setup, which tiles to create (from `/api/controls` and settings), the live stream, fallback polling, "No Response" |
| `src/accessories.ts` | one class per tile (lock, A/C, windows, switches, sensors…) |
| `src/client.ts` | the only code that talks to OpenLinko: HTTP, SSE stream, dashboard-password cookie, command queue and per-tile slots, opcode allow-list |
| `src/state.ts` | pure logic: opcodes, temperature encoding, window/sunroof/door decoding, geofence, refusal meanings, optimistic `Pending` state |
| `src/config.ts` | `baseUrl()`: host / port / https (and the legacy `url`) → base URL |
| `src/geo.ts` | `parseLatLng()`: coordinates and map links → lat/lng (local parsing only) |
| `homebridge-ui/` | the settings page: `server.js` (backend: Test connection, car location, paste parsing) and `public/` (page + map) |
| `scripts/copy-vendor.mjs` | bundles Leaflet into the settings page and stamps the script cache-buster |
| `test/` | `node:test` unit tests, with a fake OpenLinko server and a fake Homebridge that keeps its accessories between restarts |
| `.github/workflows/homebridge-checks.yml` | [Homebridge's own checks](https://github.com/homebridge/plugins/blob/latest/CHECKS.md), on every push |

## Build and test

```sh
npm install
npm test        # build + unit tests (pure logic + client against a fake OpenLinko)
npm pack        # homebridge-openlinko-x.y.z.tgz
```

## Trying it without touching your main Homebridge

Run a second, throwaway Homebridge with its own storage folder and port:

```sh
mkdir -p ~/hb-test/plugins ~/hb-test/storage
tar xzf homebridge-openlinko-*.tgz -C ~/hb-test/plugins && mv ~/hb-test/plugins/package ~/hb-test/plugins/homebridge-openlinko
# ~/hb-test/storage/config.json: its own "bridge" (unique username, port, pin) + the OpenLinko platform
homebridge -U ~/hb-test/storage -P ~/hb-test/plugins --strict-plugin-resolution
```

- Pair it in Home like any bridge. Keep the bridge `username` unchanged, or Home sees a new bridge.
- **Never run it with `-I` (insecure mode) while it's connected to a real car.** Insecure mode lets
  anyone on the LAN read and write characteristics without pairing, which includes unlocking.
- Homebridge renames its process to `homebridge`, so find a test instance by its working directory
  or port before stopping it. Don't use `pkill -f`.

The settings page can be tried the same way with a standalone Homebridge UI
(`homebridge-config-ui-x/dist/bin/standalone.js -U … -P …`). Bind it to `127.0.0.1` and reach it
through an SSH tunnel.

## Rules the code keeps

- **OpenLinko only.** No CarLinko calls, no CarLinko credentials. Everything goes through
  OpenLinko's API.
- **Never a guess.** A state the car didn't report is `null`, and Home gets "No Response". `known()` and `push()`
  in `src/accessories.ts` do this.
- **Tiles are not removed because of one answer.** See `settleCaps()` in `src/state.ts`.
- **`errText()` for every error in the log**, not `error.message`: that can quote an address or an answer.
- **Command allow-list.** `isAllowedOp()` in `src/state.ts`. Engine start/stop stays off it.
- **Privacy.** No VIN, plate or coordinates in logs. Accessory IDs come from a one-way hash of the VIN.
- **Map tiles** follow the OSMF Tile Usage Policy (see `THIRD-PARTY-NOTICES.md`). Don't add a
  proxy or prefetching.

## Releasing

1. Bump `version` in `package.json` and add its `CHANGELOG.md` section.
2. Merge to `main` (CI must be green, and the *Homebridge Checks* run must say that all checks passed).
3. On GitHub, publish a release with tag `v<version>` (target `main`) and paste that `CHANGELOG.md` section as the notes. The Homebridge UI shows these notes in its update dialog.
4. The `publish` workflow checks the tag matches `package.json`, then publishes to npm with provenance via npm Trusted Publishing (no token or 2FA prompt). A version that is already on npm is skipped.

One-time setup: on npmjs.com, open the package → Settings → Trusted Publisher → GitHub Actions, and enter this repository and the workflow file `publish.yml`.
