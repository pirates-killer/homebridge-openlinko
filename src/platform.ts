import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';
import {
  CarAccessory, ChargingAccessory, ClimateAccessory, DoorsAccessory, FindAccessory, LiftgateAccessory, LockAccessory,
  PresenceAccessory, SunroofAccessory, WindowStatusAccessory, WindowsAccessory, sunroofTiltSwitch, windowsVentSwitch,
} from './accessories.js';
import { OpenLinkoClient, errText } from './client.js';
import { baseUrl } from './config.js';
import { CommandGate } from './gate.js';
import { PLATFORM_NAME, PLUGIN_NAME, PLUGIN_VERSION } from './settings.js';
import { settleCaps, type Caps, type MissingCaps, type Summary } from './state.js';

export interface OpenLinkoConfig extends PlatformConfig {
  host?: string;
  port?: number;
  https?: boolean;
  url?: string;          // legacy single-URL setting, used only when host is empty
  password?: string;
  carName?: string;
  lock?: boolean;
  climate?: boolean;
  defaultTemp?: number;
  find?: boolean;
  windows?: boolean;
  windowsVent?: boolean;
  windowSensors?: boolean;
  sunroof?: boolean;
  sunroofTilt?: boolean;
  charging?: boolean;
  liftgate?: boolean;
  doors?: boolean;
  lowBattery?: number;
  home?: { enabled?: boolean; lat?: number; lng?: number; radius?: number };
  logStates?: boolean;
  /** Read-only mode: Home shows the car's state, but no command can be sent to the car. */
  readOnly?: boolean;
  /** Drop commands that hit two or more car tiles at once (Siri "turn on everything"). Default on. */
  groupGuard?: boolean;
}

type Kind = 'lock' | 'charging' | 'climate' | 'find' | 'windows' | 'windowsVent' | 'windowSensors'
  | 'sunroof' | 'sunroofTilt' | 'liftgate' | 'doors' | 'home';

interface Cache {
  key?: string;
  model?: string;
  caps?: Caps;
  missing?: MissingCaps;
}

const UNREACHABLE_MS = 5 * 60_000;   // OpenLinko silent this long (stream down, polls failing) -> "No Response"
const POLL_MS = 60_000;              // fallback poll while the stream is down
const LOCATION_MS = 30_000;          // /api/location is a local DB read on the OpenLinko side; the car-at-home
                                     // sensor then follows a new fix within ~30 s instead of up to a minute
const RETRY_SETUP_MS = [10_000, 30_000, 60_000, 120_000, 300_000];

export class OpenLinkoPlatform implements DynamicPlatformPlugin {
  readonly client: OpenLinkoClient;
  readonly url: string;
  readonly version = PLUGIN_VERSION;
  readonly carName: string;
  readonly defaultTemp: number;
  readonly lowBattery: number;
  readonly logStates: boolean;
  readonly readOnly: boolean;
  private readonly gate: CommandGate;
  model = '';
  serial = 'OpenLinko';
  summary: Summary = {};
  private lastOk = 0;
  private haveData = false;
  private readonly cached = new Map<string, PlatformAccessory>();
  private readonly handlers: CarAccessory[] = [];
  private presence: PresenceAccessory | null = null;
  private readonly cachePath: string;
  private refreshTimer?: NodeJS.Timeout;
  private warnedGuard = false;
  private stopped = false;
  private setupTries = 0;
  private setupError = '';
  private toldAway = false;
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(readonly log: Logging, readonly config: OpenLinkoConfig, readonly api: API) {
    this.url = baseUrl(config);
    this.client = new OpenLinkoClient(this.url, config.password ? String(config.password) : undefined, log);
    this.carName = String(config.carName || '').trim() || 'Car';
    this.defaultTemp = Number(config.defaultTemp) || 22;
    this.lowBattery = Number.isFinite(config.lowBattery) ? Number(config.lowBattery) : 20;
    this.logStates = config.logStates === true;
    this.readOnly = config.readOnly === true;
    this.gate = new CommandGate(config.groupGuard !== false, (labels, n) => this.log.warn(
      `Ignored ${n} car commands that arrived at the same moment for ${labels.length} car tiles `
      + `(${labels.join(', ')}). That is a whole-home command such as Siri "turn on everything", `
      + 'not a tap, so nothing was sent to the car. To let a scene run several car actions, '
      + 'turn off "Ignore whole-home commands" in the plugin settings.'));
    this.cachePath = join(api.user.storagePath(), 'homebridge-openlinko.json');
    api.on('didFinishLaunching', () => {
      for (const acc of this.cached.values()) {
        this.hold(acc);
      }
      this.trySetup();
    });
    api.on('shutdown', () => this.stop());
  }

  private stop(): void {
    this.stopped = true;
    this.client.stop();
    clearTimeout(this.refreshTimer);
    for (const t of this.timers) {
      clearInterval(t);
    }
    this.timers.clear();
  }

  private every(ms: number, run: () => void): void {
    this.timers.add(setInterval(run, ms));
  }

  /**
   * Tiles from the last run, until OpenLinko has answered: "No Response", instead of the state from last
   * time and taps that seem to work. The real handlers take over in buildAccessories.
   */
  private hold(acc: PlatformAccessory): void {
    const { Service, Characteristic, Perms, HapStatusError, HAPStatus } = this.api.hap;
    const away = () => new HapStatusError(HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    const names = new Set<string>([Characteristic.Name.UUID, Characteristic.ConfiguredName.UUID]);
    for (const svc of acc.services) {
      if (svc.UUID === Service.AccessoryInformation.UUID) {
        continue;
      }
      for (const c of svc.characteristics) {
        if (names.has(c.UUID)) {
          continue;
        }
        if (c.props.perms.includes(Perms.PAIRED_READ)) {
          c.onGet(() => {
            throw away();
          });
        }
        if (c.props.perms.includes(Perms.PAIRED_WRITE)) {
          c.onSet(() => {
            throw away();
          });
        }
      }
    }
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory);
  }

  // ---- data ----

  /** False before OpenLinko's first answer, and when it has been silent for too long. */
  get reachable(): boolean {
    return this.haveData && (this.client.connected || Date.now() - this.lastOk <= UNREACHABLE_MS);
  }

  /** Latest summary for onGet; throws "No Response" while OpenLinko can't be reached. */
  liveSummary(): Summary {
    if (!this.reachable) {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    }
    return this.summary;
  }

  /** Every car command goes through here (see gate.ts). */
  dispatch(tile: string, label: string, run: () => void, cancel: () => void): void {
    this.gate.submit(tile, label, run, cancel);
  }

  private onSummary(s: Summary): void {
    if (typeof s !== 'object' || s === null) {
      return;
    }
    this.toldAway = false;
    this.summary = s;
    this.haveData = true;
    this.lastOk = Date.now();
    if (s.login_guard && !this.warnedGuard) {
      this.warnedGuard = true;
      this.log.warn('OpenLinko reports its CarLinko login is paused (login guard); data may be stale and commands may fail.');
    } else if (!s.login_guard) {
      this.warnedGuard = false;
    }
    for (const h of this.handlers) {
      try {
        h.update(s);
      } catch (e) {
        this.log.debug(`update failed: ${errText(e)}`);
      }
    }
  }

  /** After a command: re-read the summary a little later, in case the stream has nothing new yet. */
  refreshSoon(): void {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.client.summary().then((s) => this.onSummary(s)).catch(() => undefined);
    }, 10_000);
  }

  // ---- setup ----

  private readCache(): Cache {
    try {
      return JSON.parse(readFileSync(this.cachePath, 'utf8')) as Cache;
    } catch {
      return {};
    }
  }

  private writeCache(c: Cache): void {
    try {
      writeFileSync(this.cachePath, JSON.stringify(c, null, 2));
    } catch (e) {
      this.log.debug(`could not write ${this.cachePath}: ${errText(e)}`);
    }
  }

  private trySetup(): void {
    this.setup().catch((e: unknown) => this.log.error(`Setting up the car tiles failed: ${errText(e)}`));
  }

  private async setup(): Promise<void> {
    if (this.stopped) {
      return;
    }
    let cache = this.readCache();
    try {
      const [answer, summary] = await Promise.all([this.client.caps(), this.client.summary()]);
      const { caps, missing } = settleCaps(cache.caps, answer, cache.missing);
      if (Object.keys(missing).length) {
        this.log.warn(`OpenLinko no longer lists something this car could do (${Object.keys(missing).join(', ')}). `
          + 'Its tiles stay for now, in case it is a passing problem. They are removed when it is still missing in a few days, '
          + 'at a restart of Homebridge; or turn them off in the plugin settings.');
      }
      // A stable, non-reversible id: the VIN itself never leaves OpenLinko through this plugin. Once chosen it
      // stays: an answer without the VIN must not cost the tiles their rooms and automations.
      const vin = summary.vehicle?.vin || answer.plate || 'car';
      const key = cache.key ?? this.cachedKey() ?? createHash('sha256').update('openlinko:' + vin).digest('hex').slice(0, 16);
      cache = { key, model: summary.vehicle?.model ?? cache.model, caps, missing };
      this.writeCache(cache);
      this.onSummary(summary);
      this.log.info(`Connected to OpenLinko: ${summary.vehicle?.model ?? 'car'}, battery ${summary.battery ?? '?'}%`);
    } catch (e) {
      const msg = errText(e);
      if (!cache.caps) {
        const wait = RETRY_SETUP_MS[Math.min(this.setupTries++, RETRY_SETUP_MS.length - 1)];
        // once per problem: it can last a whole night
        this.log[msg === this.setupError ? 'debug' : 'error'](`Can't reach OpenLinko (${msg}). Is the dashboard running at ${this.url}? Trying again by itself.`);
        this.setupError = msg;
        // keep restored accessories as they are (showing No Response) until OpenLinko answers
        const t = setTimeout(() => {
          this.timers.delete(t);
          this.trySetup();
        }, wait);
        this.timers.add(t);
        return;
      }
      this.log.warn(`OpenLinko isn't answering yet (${msg}); using the car's saved capabilities.`);
    }
    this.model = cache.model ?? '';
    this.serial = `OL-${cache.key?.slice(0, 8) ?? '0'}`;
    await this.buildAccessories(cache.key ?? 'car', cache.caps ?? {});
    if (this.stopped) {
      return;
    }
    this.client.on('summary', (s: Summary) => this.onSummary(s));
    this.client.on('connected', () => this.log.debug('OpenLinko stream connected'));
    this.client.start();
    this.every(POLL_MS, () => {
      if (!this.reachable && !this.toldAway) {
        this.toldAway = true;
        this.handlers.forEach((h) => h.unavailable());
      }
      if (!this.client.connected) {
        this.client.summary().then((s) => this.onSummary(s)).catch((e: unknown) => {
          this.log.debug(`poll failed: ${errText(e)}`);
        });
      }
    });
  }

  /** The id the tiles were made with, should the plugin's own file be gone. */
  private cachedKey(): string | undefined {
    for (const a of this.cached.values()) {
      if (typeof a.context.key === 'string') {
        return a.context.key;
      }
    }
    return undefined;
  }

  private async buildAccessories(key: string, caps: Caps): Promise<void> {
    const c = this.config;
    const name = this.carName;
    const want = new Map<Kind, string>();
    const on = (v: boolean | undefined, dflt: boolean) => (v === undefined ? dflt : v);
    if (on(c.lock, true) && caps.lock !== false) {
      want.set('lock', name);
    }
    if (on(c.charging, true)) {
      want.set('charging', `${name} Charging`);
    }
    if (on(c.climate, true) && caps.ac?.switch) {
      want.set('climate', `${name} A/C`);
    }
    if (on(c.find, true) && caps.find && !this.readOnly) {   // a button with no state: nothing to show read-only
      want.set('find', `Find ${name}`);
    }
    if (on(c.windows, true) && (caps.windows?.open || caps.windows?.close)) {
      want.set('windows', `${name} Windows`);
      if (on(c.windowsVent, true) && caps.windows?.vent) {
        want.set('windowsVent', `${name} Windows Vent`);
      }
    }
    if (on(c.windowSensors, true) && (caps.windows?.open || caps.windows?.close)) {
      want.set('windowSensors', `${name} Window Status`);
    }
    if (on(c.sunroof, false) && caps.sunroof?.open) {
      want.set('sunroof', `${name} Sunroof`);
      if (on(c.sunroofTilt, true) && caps.sunroof?.tilt) {
        want.set('sunroofTilt', `${name} Sunroof Tilt`);
      }
    }
    if (on(c.liftgate, false) && (caps.liftgate || caps.trunk)) {
      want.set('liftgate', `${name} Liftgate`);
    }
    if (on(c.doors, true)) {
      want.set('doors', `${name} Doors`);
    }
    if (this.readOnly) {
      this.log.info('Read-only mode: Home shows the car\'s state, and no command can be sent to the car.');
    }
    const fence = this.fence();
    if (fence) {
      const loc = await this.client.location().catch(() => undefined);
      if (loc === null && !this.cached.has(this.uuid(key, 'home'))) {
        this.log.warn('"Car at home" needs an OpenLinko with the car location feature (/api/location); skipping it.');
      } else {
        if (loc && !loc.enabled) {
          this.log.warn('"Car at home": location is off in OpenLinko. Set "location": true in its creds.json.');
        }
        want.set('home', `${name} Home`);
      }
    }

    const keep = new Set<string>();
    for (const [kind, label] of want) {
      const uuid = this.uuid(key, kind);
      keep.add(uuid);
      let acc = this.cached.get(uuid);
      if (!acc) {
        acc = new this.api.platformAccessory(label, uuid);
        acc.context.kind = kind;
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
        this.log.info(`Added ${label}`);
      }
      acc.context.kind = kind;
      acc.context.key = key;
      const h = this.handler(kind, acc, label, caps, fence);
      this.handlers.push(h);
      if (h instanceof PresenceAccessory) {
        this.presence = h;
      }
    }
    // a mistake in the home position is no reason to lose the tile: it shows "No Response" until it is corrected
    if (c.home?.enabled && !fence) {
      keep.add(this.uuid(key, 'home'));
    }
    const stale = [...this.cached.values()].filter((a) => !keep.has(a.UUID));
    if (stale.length) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      this.log.info(`Removed ${stale.map((a) => a.displayName).join(', ')}`);
    }
    if (this.haveData) {
      this.onSummary(this.summary);
    }
    if (this.presence) {
      const tick = () => {
        this.client.location().then((l) => (l ? this.presence?.updateLocation(l) : this.presence?.show()))
          .catch(() => this.presence?.show());
      };
      tick();
      this.every(LOCATION_MS, tick);
    }
  }

  private uuid(key: string, kind: Kind): string {
    return this.api.hap.uuid.generate(`${PLUGIN_NAME}:${key}:${kind}`);
  }

  private fence(): { lat: number; lng: number; radius: number } | null {
    const h = this.config.home;
    if (!h?.enabled) {
      return null;
    }
    const lat = Number(h.lat);
    const lng = Number(h.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) {
      this.log.warn('"Car at home" is on but the home latitude/longitude are missing or invalid; skipping it.');
      return null;
    }
    return { lat, lng, radius: Math.max(50, Number(h.radius) || 150) };
  }

  private handler(kind: Kind, acc: PlatformAccessory, label: string, caps: Caps,
    fence: { lat: number; lng: number; radius: number } | null): CarAccessory {
    switch (kind) {
      case 'lock': return new LockAccessory(this, acc, label);
      case 'climate': return new ClimateAccessory(this, acc, label, caps.ac);
      case 'find': return new FindAccessory(this, acc, label);
      case 'charging': return new ChargingAccessory(this, acc, label);
      case 'windows': return new WindowsAccessory(this, acc, label);
      case 'windowsVent': return windowsVentSwitch(this, acc, label);
      case 'windowSensors': return new WindowStatusAccessory(this, acc, label);
      case 'sunroof': return new SunroofAccessory(this, acc, label);
      case 'sunroofTilt': return sunroofTiltSwitch(this, acc, label);
      case 'liftgate': return new LiftgateAccessory(this, acc, label);
      case 'doors': return new DoorsAccessory(this, acc, label);
      case 'home': return new PresenceAccessory(this, acc, label, fence!);
    }
  }
}
