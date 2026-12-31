// Pure mapping between OpenLinko's JSON and what the HomeKit services show. No Homebridge imports
// here, so all of it is unit-tested in test/state.test.ts.

/** The subset of OpenLinko's GET /api/summary (and each /api/stream event) this plugin reads. */
export interface Summary {
  vehicle?: { plate?: string; model?: string; vin?: string };
  online?: boolean;
  age_min?: number | null;
  battery?: number | null;
  range_km?: number | null;
  unlocked?: boolean | null;
  moving?: boolean | null;
  volt12?: number | null;
  charging?: { active?: boolean; rate_kw?: number | null } | null;
  doors?: number | null;
  trunk_open?: boolean | null;
  window_state?: (string | number)[] | null;
  sunroof?: string | number | null;
  ac_on?: boolean | null;
  ac_temp_c?: number | null;
  login_guard?: unknown;
}

/** GET /api/controls -> caps: what this car's vehicleControlConfig says it supports. */
export interface Caps {
  lock?: boolean;
  windows?: { open?: boolean; close?: boolean; vent?: boolean };
  sunroof?: { open?: boolean; tilt?: boolean };
  liftgate?: boolean;
  trunk?: boolean;
  find?: boolean;
  ac?: { switch?: boolean; temp?: boolean; min?: number | null; max?: number | null; step?: number | null };
  plate?: string;
}

const CAP_FIELDS = ['lock', 'windows', 'sunroof', 'liftgate', 'trunk', 'find', 'ac'] as const;
type CapField = (typeof CAP_FIELDS)[number];

/** Since when a capability is missing from OpenLinko's answers, and in how many of them. */
export type MissingCaps = Partial<Record<CapField, { since: number; times: number }>>;

/** A capability is only given up after this many answers without it, spread over at least this long. */
export const GIVE_UP_TIMES = 3;
export const GIVE_UP_MS = 3 * 24 * 3600_000;

function has(caps: Caps, f: CapField): boolean {
  const v = caps[f];
  return typeof v === 'object' && v !== null ? Object.values(v).some((x) => x === true) : v === true;
}

/**
 * The capabilities to go by. Removing a tile costs its room, scenes and automations, so when the car
 * could do something before and one answer leaves it out, the earlier answer still counts for now.
 */
export function settleCaps(before: Caps | undefined, now: Caps, missing: MissingCaps = {}, t = Date.now()): { caps: Caps; missing: MissingCaps } {
  const caps: Caps = { ...now };
  const still: MissingCaps = {};
  for (const f of CAP_FIELDS) {
    if (!before || !has(before, f) || has(now, f)) {
      continue;
    }
    const m = { since: missing[f]?.since ?? t, times: (missing[f]?.times ?? 0) + 1 };
    if (m.times >= GIVE_UP_TIMES && t - m.since >= GIVE_UP_MS) {
      continue;
    }
    still[f] = m;
    Object.assign(caps, { [f]: before[f] });
  }
  return { caps, missing: still };
}

/** GET /api/location (OpenLinko's opt-in car location feature). */
export interface Location {
  enabled?: boolean;
  lat?: number | null;
  lng?: number | null;
  ts?: number | null;
  age_s?: number | null;
  moving?: boolean;
}

/** POST /api/control reply. ok = reached the T-Box and not refused; confirmed = the car said 00. */
export interface ControlResult {
  ok?: boolean;
  confirmed?: boolean;
  code?: string;
  result?: string | null;
  reason?: string | null;
  msg?: string | null;
  error?: string | null;
}

// The only commands this plugin will ever send. Engine start/stop (740700/740800) is deliberately
// absent: a stray tap or automation should never be able to start a car.
export const OP = {
  lock: '740100',
  unlock: '740200',
  acOn: '741001',
  acOff: '741000',
  windowsClose: '740500',
  windowsVent: '740E00',
  windowsOpen: '740600',
  sunroofClose: '740F00',
  sunroofOpen: '740F01',
  sunroofTilt: '740F02',
  liftgateOpen: '740300',
  liftgateClose: '740A00',
  find: '740400',
} as const;

const ALLOWED = new Set<string>(Object.values(OP));
const TEMP_OP = /^7411[0-9A-F]{2}$/;

/** True for an opcode this plugin is allowed to send. */
export function isAllowedOp(op: string): boolean {
  const k = op.toUpperCase();
  return ALLOWED.has(k) || TEMP_OP.test(k);
}

/** A/C set-point command: 7411 + one byte = 0x80 + 2 x degC (half degrees fit; 22.0 C = 7411AC). */
export function tempOp(c: number): string {
  const b = 0x80 + Math.round(c * 2);
  if (b < 0x80 || b > 0xff) {
    throw new RangeError(`temperature out of range: ${c}`);
  }
  return '7411' + b.toString(16).toUpperCase().padStart(2, '0');
}

/** Byte 24 as the A/C set-point (2 x degC, optional 0x80 flag), or null when it isn't one. */
export function decodeSetPoint(raw: number | null | undefined): number | null {
  if (raw === null || raw === undefined || !raw) {
    return null;
  }
  const c = (raw & 0x7f) / 2;
  return c >= 15 && c <= 32 ? c : null;
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

/** Snap a temperature onto the car's own range and step. */
export function snapTemp(c: number, caps: Caps['ac']): number {
  const min = caps?.min ?? 15.5;
  const max = caps?.max ?? 30.5;
  const step = caps?.step || 0.5;
  return clamp(Math.round((c - min) / step) * step + min, min, max);
}

// ---- windows ----
// The car opens, vents or closes ALL windows together: there is no per-window command anywhere in
// CarLinko's command set. It does report each window: 2 bits each, MSB first (driver, passenger,
// rear driver-side, rear passenger-side): closed / open / partial. On a Tiggo 7 CSH "windows open"
// read 0x55 (all four "open"), a vent reads "partial".

export const WINDOW_NAMES = ['Driver', 'Passenger', 'Rear driver-side', 'Rear passenger-side'] as const;

function windows(ws: Summary['window_state']): (string | number)[] | null {
  return Array.isArray(ws) && ws.length === 4 ? ws : null;
}

/** Any window not closed (open or vented). null = unknown. */
export function anyWindowOpen(ws: Summary['window_state']): boolean | null {
  const w = windows(ws);
  return w ? w.some((x) => x !== 'closed') : null;
}

/** Windows vented: some partly open and none fully open. null = unknown. */
export function windowsVented(ws: Summary['window_state']): boolean | null {
  const w = windows(ws);
  return w ? w.some((x) => x === 'partial') && !w.some((x) => x === 'open') : null;
}

/** One window (0-3, see WINDOW_NAMES) not closed. null = unknown. */
export function windowOpen(ws: Summary['window_state'], i: number): boolean | null {
  const w = windows(ws);
  return w && w[i] !== undefined ? w[i] !== 'closed' : null;
}

// ---- sunroof ----
// OpenLinko decodes byte 9 with the Omoda E5's values (0x00 closed, 0x08 open, 0x0B tilt) and passes
// anything else through as a number. A Tiggo 7 CSH reads 0x07 while open, so any other non-zero
// value is taken as open (its tilt value isn't known yet).

export type RoofState = 'closed' | 'open' | 'tilt';

export function sunroofState(s: Summary['sunroof']): RoofState | null {
  if (s === 'closed' || s === 0) {
    return 'closed';
  }
  if (s === 'tilt' || s === 0x0b) {
    return 'tilt';
  }
  if (s === 'open' || (typeof s === 'number' && s > 0)) {
    return 'open';
  }
  return null;
}

/** Charging now? null = unknown. */
export function isCharging(s: Summary): boolean | null {
  return typeof s.charging?.active === 'boolean' ? s.charging.active : null;
}

/** Door bitmask (bits 0-3 = the four doors). null = unknown. */
export function anyDoorOpen(doors: number | null | undefined): boolean | null {
  return doors === null || doors === undefined ? null : (doors & 0x0f) !== 0;
}

// ---- location ----

/** Great-circle distance in metres. */
export function haversineM(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad;
  const dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * Is the car at home? Hysteresis so a fix wobbling on the edge doesn't flap the sensor:
 * it must come within `radius` to count as home, and leave `radius * 1.5` to count as away.
 */
export function atHome(loc: Location, home: { lat: number; lng: number; radius: number }, prev: boolean | null): boolean | null {
  if (!loc.enabled || typeof loc.lat !== 'number' || typeof loc.lng !== 'number') {
    return null;
  }
  const d = haversineM(loc.lat, loc.lng, home.lat, home.lng);
  if (prev === true) {
    return d <= home.radius * 1.5;
  }
  return d <= home.radius;
}

// ---- optimistic targets ----

/**
 * After a command, HomeKit shows the target ("Unlocking...") while the car catches up. Telemetry
 * that arrives in the meantime may still be the old state, so the target only follows telemetry
 * again once it agrees or the hold expires.
 */
export class Pending<T> {
  private value: T | null = null;
  private until = 0;

  constructor(private readonly holdMs: number, private readonly now: () => number = Date.now) {}

  set(v: T): void {
    this.value = v;
    this.until = this.now() + this.holdMs;
  }

  clear(): void {
    this.value = null;
    this.until = 0;
  }

  /** The target to show, given what telemetry currently says. */
  target(actual: T | null): T | null {
    if (this.value === null) {
      return actual;
    }
    if (actual === this.value || this.now() >= this.until) {
      this.clear();
      return actual;
    }
    return this.value;
  }

  get active(): boolean {
    return this.value !== null && this.now() < this.until;
  }
}

/** A short human message for a failed control reply. */
// What the car's result byte means, taken from the CarLinko app (1.14.10): the response handler maps
// each byte to a message, and the meaning is the same across command families (0x21 is "Door open,
// window opening is not supported" for windows and "Door open, locking is not supported" for locks).
const REFUSALS: Record<string, string> = {
  '21': 'a door is open',
  '22': 'a door is unlocked; lock the car first',
  '23': 'the car is switched on',
  '2A': 'the car is moving',
  '2B': 'the bonnet is open',
  '35': 'the boot is not fully closed',
  '4D': 'maintenance mode is on (only lock and unlock work)',
  '66': 'car control system error',
  '75': 'the car is updating its firmware; try again later',
  '91': "the driver's seat is occupied",
  '92': 'the A/C failed to start',
  '93': 'the car is not in remote mode',
  '94': 'high-voltage system fault',
  '95': 'battery too low',
  '96': 'a key is inside the car',
  '97': 'the boot is open',
  '98': 'the registered VIN does not match the car',
  '99': 'T-Box authentication failed',
  '9A': 'not in P',
  '9B': 'the hazard lights are on',
  '9C': 'another vehicle condition',
  '9D': 'high-voltage system fault',
  '9E': 'high-voltage battery charge too low',
  '9F': 'the car is unlocked; lock it first',
  'A0': 'abnormal battery voltage',
  'A1': 'another vehicle condition',
  'A2': "the car's power is not OFF",
  'A3': 'remote start limit reached; start the car by hand once',
  'A4': 'remote start limit reached; start the car by hand once',
  'A5': 'another vehicle condition',
  'A6': 'low fuel pressure',
  'A7': 'high coolant temperature',
  'A8': '12 V battery below 11.5 V',
  'A9': 'not in P',
  'AB': 'the car is not charging',
  'B0': 'child presence mode conditions not met',
};

/** Plain-words meaning of a refusal byte, or null when it isn't one we know. */
export function refusalText(result: string | null | undefined): string | null {
  return result ? REFUSALS[String(result).toUpperCase()] ?? null : null;
}

/**
 * A short human message for a failed control reply. A refusal byte we know is explained in plain
 * words with what to do (same source as OpenLinko's texts: the CarLinko app). Anything else --
 * 0x44 "no operation permission", a rejected frame, a network error -- keeps OpenLinko's wording.
 */
export function controlError(r: ControlResult): string {
  const known = refusalText(r.result);
  if (known) {
    return `Car refused: ${known} (0x${String(r.result).toUpperCase()})`;
  }
  return r.reason || r.error || r.msg || (r.code ? `CarLinko code ${r.code}` : 'unknown error');
}
