import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as hapNs from '@homebridge/hap-nodejs';
import {
  ChargingAccessory, ClimateAccessory, DoorsAccessory, LiftgateAccessory, LockAccessory, PresenceAccessory, SunroofAccessory,
  WindowStatusAccessory, WindowsAccessory, windowsVentSwitch, type CarAccessory,
} from '../src/accessories.js';
import { CommandGate } from '../src/gate.js';
import type { OpenLinkoPlatform } from '../src/platform.js';
import { OP, type ControlResult, type Summary } from '../src/state.js';

// The real HAP library (Homebridge's own dependency), so services and characteristics behave as in Home.
const hap = (hapNs as unknown as { default?: typeof hapNs }).default ?? hapNs;
const C = hap.Characteristic;
type Svc = InstanceType<typeof hap.Service>;

/** Just enough of a PlatformAccessory for the tiles: services by type/subtype, and a context. */
class FakeAccessory {
  readonly context: Record<string, unknown>;
  readonly services: Svc[] = [];
  readonly displayName = 'Test';
  constructor(kind: string) {
    this.context = { kind };
  }
  getService(t: { UUID: string }): Svc | undefined {
    return this.services.find((s) => s.UUID === t.UUID && !s.subtype);
  }
  getServiceById(t: { UUID: string }, sub: string): Svc | undefined {
    return this.services.find((s) => s.UUID === t.UUID && s.subtype === sub);
  }
  addService(s: Svc | (new (...a: unknown[]) => Svc), ...args: unknown[]): Svc {
    const svc = typeof s === 'function' ? new s(...args) : s;     // like Homebridge: an instance or a class
    this.services.push(svc);
    return svc;
  }
}

/** A platform stand-in. Its client shares a command that's already on its way, like the real one. */
function fakePlatform(opts: { logStates?: boolean; readOnly?: boolean; refuse?: boolean } = {}) {
  const lines: string[] = [];
  const sent: string[] = [];
  const slots = new Map<string, { op: string; p: Promise<ControlResult> }>();
  const pending: Array<() => void> = [];
  const client = {
    isQueued: (op: string, slot?: string) => !!slot && slots.get(slot)?.op === op,
    control(op: string, slot = '') {
      const s = slots.get(slot);
      if (s && s.op === op) {
        return s.p;
      }
      sent.push(op);
      const p = new Promise<ControlResult>((resolve) => {
        pending.push(() => {
          slots.delete(slot);
          resolve(opts.refuse ? { ok: false, reason: 'a door is open' } : { ok: true, confirmed: true });
        });
      });
      slots.set(slot, { op, p });
      return p;
    },
  };
  const log = {
    info: (m: string) => lines.push(m),
    warn: (m: string) => lines.push(`WARN ${m}`),
    error: (m: string) => lines.push(`ERROR ${m}`),
    debug: () => undefined,
  };
  const platform = {
    api: { hap }, log, client, model: 'Test', serial: 'SN', version: '0.0.0', carName: 'Tiggo',
    defaultTemp: 22, lowBattery: 20, logStates: !!opts.logStates, readOnly: !!opts.readOnly, summary: {} as Summary,
    dispatch: (_tile: string, _label: string, run: () => void) => run(),
    liveSummary(): Summary {
      return this.summary;
    },
    refreshSoon: () => undefined,
    reachable: true,
  };
  return { platform: platform as unknown as OpenLinkoPlatform, lines, sent, finishAll: () => pending.splice(0).forEach((f) => f()) };
}

/** Record the names of the characteristics a service is told about, in order. */
function recordPushes(svc: Svc): string[] {
  const order: string[] = [];
  const orig = svc.updateCharacteristic.bind(svc);
  svc.updateCharacteristic = ((c: { name?: string } | string, v: unknown) => {
    order.push(typeof c === 'string' ? c : String(c.name));
    return orig(c as never, v as never);
  }) as typeof svc.updateCharacteristic;
  return order;
}

const tick = () => new Promise((r) => setImmediate(r));

test('lock: Home is told the target state before the current one, both ways', () => {
  const { platform } = fakePlatform();
  const acc = new FakeAccessory('lock');
  const lock = new LockAccessory(platform, acc as never, 'Tiggo');
  const svc = acc.services.find((s) => s.UUID === hap.Service.LockMechanism.UUID)!;
  const order = recordPushes(svc);
  lock.update({ unlocked: true });     // parked: the car unlocks itself
  lock.update({ unlocked: false });    // driving off: the car locks itself
  assert.deepEqual(order, ['LockTargetState', 'LockCurrentState', 'LockTargetState', 'LockCurrentState']);
  assert.equal(svc.getCharacteristic(C.LockTargetState).value, C.LockTargetState.SECURED);
  assert.equal(svc.getCharacteristic(C.LockCurrentState).value, C.LockCurrentState.SECURED);
});

test('logStates: one line per change of what Home shows, none when it is off', () => {
  const on = fakePlatform({ logStates: true });
  const acc = new FakeAccessory('lock');
  const lock = new LockAccessory(on.platform, acc as never, 'Tiggo');
  lock.update({ unlocked: false });
  lock.update({ unlocked: false });    // same state again: no new line
  lock.update({ unlocked: true });
  assert.deepEqual(on.lines, [
    'Tiggo: Home shows lock target Locked (start)',
    'Tiggo: Home shows lock Locked (start)',
    'Tiggo: Home shows lock target Unlocked',
    'Tiggo: Home shows lock Unlocked',
  ]);

  const off = fakePlatform();
  const lock2 = new LockAccessory(off.platform, new FakeAccessory('lock') as never, 'Tiggo');
  lock2.update({ unlocked: false });
  lock2.update({ unlocked: true });
  assert.deepEqual(off.lines, []);
});

test('a request Home sends twice goes to the car once, and the log says so', async () => {
  const { platform, lines, sent, finishAll } = fakePlatform();
  const acc = new FakeAccessory('windowsVent');
  windowsVentSwitch(platform, acc as never, 'Tiggo Windows Vent');
  const sw = acc.services.find((s) => s.UUID === hap.Service.Switch.UUID)!;
  void sw.getCharacteristic(C.On).setValue(true);
  await tick();
  void sw.getCharacteristic(C.On).setValue(true);      // Home asks again before the car answered
  await tick();
  assert.deepEqual(sent, [OP.windowsVent]);             // exactly one command went out
  finishAll();
  await tick();
  await tick();
  assert.deepEqual(lines, [
    'Tiggo Windows Vent: vent the windows',
    'Tiggo Windows Vent: vent the windows (already on its way, not sent again)',
    'Tiggo Windows Vent: vent the windows — done',
  ]);
});

// ---- read-only mode ----

const W = hap.Perms.PAIRED_WRITE;

test('read-only: control characteristics lose write permission; state still updates', () => {
  const { platform } = fakePlatform({ readOnly: true });
  const acc = new FakeAccessory('lock');
  const lock = new LockAccessory(platform, acc as never, 'Tiggo');
  const svc = acc.services.find((x) => x.UUID === hap.Service.LockMechanism.UUID)!;
  assert.ok(!svc.getCharacteristic(C.LockTargetState).props.perms.includes(W));
  lock.update({ unlocked: true });
  assert.equal(svc.getCharacteristic(C.LockCurrentState).value, C.LockCurrentState.UNSECURED);
});

test('read-only off again: write permission comes back even if the cached tile had none', () => {
  const { platform } = fakePlatform();
  const acc = new FakeAccessory('lock');
  const cached = new hap.Service.LockMechanism('Tiggo');
  cached.getCharacteristic(C.LockTargetState).setProps({ perms: [hap.Perms.PAIRED_READ, hap.Perms.NOTIFY] });
  acc.services.push(cached);                                  // as Homebridge restores it
  new LockAccessory(platform, acc as never, 'Tiggo');
  assert.ok(cached.getCharacteristic(C.LockTargetState).props.perms.includes(W));
});

test('read-only: a write that still arrives is not sent, and Home is put back', async () => {
  const { platform, lines, sent } = fakePlatform({ readOnly: true });
  const acc = new FakeAccessory('lock');
  new LockAccessory(platform, acc as never, 'Tiggo');
  const svc = acc.services.find((x) => x.UUID === hap.Service.LockMechanism.UUID)!;
  // call the set handler directly, as if a write got past HAP's permission check
  await (svc.getCharacteristic(C.LockTargetState) as unknown as { handleSetRequest: (v: unknown) => Promise<void> })
    .handleSetRequest(C.LockTargetState.UNSECURED).catch(() => undefined);
  await tick();
  assert.deepEqual(sent, []);
  assert.ok(lines.some((l) => /unlock not sent: read-only mode/.test(l)));
});

test('A/C temperature stays read-only when the car has no set-point, whatever the mode', () => {
  const { platform } = fakePlatform();
  const acc = new FakeAccessory('climate');
  new ClimateAccessory(platform, acc as never, 'Tiggo A/C', { switch: true, temp: false });
  const svc = acc.services.find((x) => x.UUID === hap.Service.HeaterCooler.UUID)!;
  assert.ok(!svc.getCharacteristic(C.CoolingThresholdTemperature).props.perms.includes(W));
  assert.ok(svc.getCharacteristic(C.Active).props.perms.includes(W));
});

// ---- whole-home command guard ----

test('gate: commands for two or more tiles at once are all dropped', async () => {
  const ran: string[] = [];
  const cancelled: string[] = [];
  let blocked: string[] = [];
  const g = new CommandGate(true, (labels) => (blocked = labels), 20);
  g.submit('a', 'Find', () => ran.push('find'), () => cancelled.push('find'));
  g.submit('b', 'Vent', () => ran.push('vent'), () => cancelled.push('vent'));
  g.submit('c', 'Tilt', () => ran.push('tilt'), () => cancelled.push('tilt'));
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(ran, []);
  assert.deepEqual(cancelled, ['find', 'vent', 'tilt']);
  assert.deepEqual(blocked, ['Find', 'Vent', 'Tilt']);
});

test('gate: several writes to ONE tile (A/C on + temperature) go through, and a later tap is a new batch', async () => {
  const ran: string[] = [];
  const g = new CommandGate(true, () => assert.fail('nothing should be blocked'), 20);
  g.submit('ac', 'A/C', () => ran.push('on'), () => undefined);
  g.submit('ac', 'A/C', () => ran.push('temp'), () => undefined);
  await new Promise((r) => setTimeout(r, 40));
  g.submit('lock', 'Lock', () => ran.push('lock'), () => undefined);
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(ran, ['on', 'temp', 'lock']);
});

test('gate off: commands run at once', () => {
  const ran: string[] = [];
  const g = new CommandGate(false, () => undefined, 20);
  g.submit('a', 'A', () => ran.push('a'), () => undefined);
  g.submit('b', 'B', () => ran.push('b'), () => undefined);
  assert.deepEqual(ran, ['a', 'b']);
});

// ---- Homebridge's "common mistakes": https://developers.homebridge.io/#/certification/common-mistakes ----

type Gettable = { handleGetRequest: () => Promise<unknown>; handleSetRequest: (v: unknown) => Promise<unknown> };
const read = (svc: Svc, c: { UUID: string }) => (svc.getCharacteristic(c as never) as unknown as Gettable).handleGetRequest();
const write = (svc: Svc, c: { UUID: string }, v: unknown) => (svc.getCharacteristic(c as never) as unknown as Gettable).handleSetRequest(v);
const FENCE = { lat: 3, lng: 101, radius: 150 };

test('a state the car did not report is "No Response" in Home, never a guess', async () => {
  const cases: Array<[string, (p: OpenLinkoPlatform, a: never) => CarAccessory, Array<{ UUID: string }>]> = [
    ['lock', (p, a) => new LockAccessory(p, a, 'T'), [C.LockTargetState, C.BatteryLevel, C.ChargingState, C.StatusLowBattery]],
    ['climate', (p, a) => new ClimateAccessory(p, a, 'T', { switch: true, temp: true }), [C.Active, C.CurrentHeaterCoolerState]],
    ['charging', (p, a) => new ChargingAccessory(p, a, 'T'), [C.OccupancyDetected]],
    ['windows', (p, a) => new WindowsAccessory(p, a, 'T'), [C.CurrentPosition, C.TargetPosition, C.PositionState]],
    ['sunroof', (p, a) => new SunroofAccessory(p, a, 'T'), [C.CurrentPosition, C.TargetPosition, C.PositionState]],
    ['windowsVent', (p, a) => windowsVentSwitch(p, a, 'T'), [C.On]],
    ['windowSensors', (p, a) => new WindowStatusAccessory(p, a, 'T'), [C.ContactSensorState]],
    ['liftgate', (p, a) => new LiftgateAccessory(p, a, 'T'), [C.CurrentDoorState, C.TargetDoorState, C.ObstructionDetected]],
    ['doors', (p, a) => new DoorsAccessory(p, a, 'T'), [C.ContactSensorState]],
    ['home', (p, a) => new PresenceAccessory(p, a, 'T', FENCE), [C.OccupancyDetected]],
  ];
  for (const [kind, make, chars] of cases) {
    const { platform } = fakePlatform();
    const acc = new FakeAccessory(kind);
    const tile = make(platform, acc as never);
    tile.update({});
    for (const c of chars) {
      const svc = acc.services.find((s) => s.testCharacteristic(c as never))!;
      const answer = await read(svc, c).then((v) => v, () => 'No Response');
      assert.equal(answer, 'No Response', `${kind}: ${svc.getCharacteristic(c as never).displayName}`);
    }
  }
});

test('the same tiles answer as soon as the car reports', async () => {
  const { platform } = fakePlatform();
  const s: Summary = { unlocked: false, battery: 60, charging: { active: false }, doors: 0, trunk_open: false, window_state: ['closed', 'closed', 'open', 'closed'] };
  (platform as { summary: Summary }).summary = s;
  const doors = new FakeAccessory('doors');
  new DoorsAccessory(platform, doors as never, 'T').update(s);
  assert.equal(await read(doors.services[1], C.ContactSensorState), C.ContactSensorState.CONTACT_DETECTED);
  const win = new FakeAccessory('windowSensors');
  new WindowStatusAccessory(platform, win as never, 'T').update(s);
  const states = await Promise.all(win.services.slice(1).map((x) => read(x, C.ContactSensorState)));
  assert.deepEqual(states, [0, 0, 1, 0]);
  const lock = new FakeAccessory('lock');
  new LockAccessory(platform, lock as never, 'T').update(s);
  assert.equal(await read(lock.services.find((x) => x.UUID === hap.Service.Battery.UUID)!, C.BatteryLevel), 60);
});

test('a refused command fails in Home too, and the tile goes back', async () => {
  const { platform, finishAll, lines } = fakePlatform({ refuse: true });
  (platform as { summary: Summary }).summary = { unlocked: false };
  const acc = new FakeAccessory('lock');
  new LockAccessory(platform, acc as never, 'T');
  const svc = acc.services.find((x) => x.UUID === hap.Service.LockMechanism.UUID)!;
  const tap = write(svc, C.LockTargetState, C.LockTargetState.UNSECURED);
  await tick();
  finishAll();
  await assert.rejects(tap);
  assert.equal(svc.getCharacteristic(C.LockTargetState).value, C.LockTargetState.SECURED);
  assert.ok(lines.some((l) => /unlock failed/.test(l)));
});

test('nothing is sent, and the tap fails, while OpenLinko is away', async () => {
  const { platform, sent } = fakePlatform();
  (platform as unknown as { reachable: boolean }).reachable = false;
  const acc = new FakeAccessory('lock');
  new LockAccessory(platform, acc as never, 'T');
  const svc = acc.services.find((x) => x.UUID === hap.Service.LockMechanism.UUID)!;
  await assert.rejects(write(svc, C.LockTargetState, C.LockTargetState.SECURED));
  assert.deepEqual(sent, []);
});

test('a slow car: Home gets its answer in time, and a failure after that puts the tile back', async () => {
  const { platform, finishAll } = fakePlatform({ refuse: true });
  (platform as { summary: Summary }).summary = { unlocked: false };
  const acc = new FakeAccessory('lock');
  new LockAccessory(platform, acc as never, 'T');
  const svc = acc.services.find((x) => x.UUID === hap.Service.LockMechanism.UUID)!;
  const t0 = Date.now();
  await write(svc, C.LockTargetState, C.LockTargetState.UNSECURED);
  assert.ok(Date.now() - t0 < 3_000);       // HAP warns about a slow plugin after 3 s
  finishAll();
  await tick();
  await tick();
  assert.equal(svc.getCharacteristic(C.LockTargetState).value, C.LockTargetState.SECURED);
});

test('Windows Vent off closes nothing when the windows are not vented', async () => {
  const { platform, sent, finishAll } = fakePlatform();
  const acc = new FakeAccessory('windowsVent');
  windowsVentSwitch(platform, acc as never, 'T');
  const svc = acc.services.find((s) => s.UUID === hap.Service.Switch.UUID)!;
  const state = platform as { summary: Summary };
  state.summary = { window_state: ['open', 'open', 'open', 'open'] };     // open, but not by this switch
  await write(svc, C.On, false);
  assert.deepEqual(sent, []);
  state.summary = {};                                                     // nobody knows: not sent either
  await assert.rejects(write(svc, C.On, false));
  assert.deepEqual(sent, []);
  state.summary = { window_state: ['partial', 'partial', 'closed', 'closed'] };
  const off = write(svc, C.On, false);
  await tick();
  finishAll();
  await off;
  assert.deepEqual(sent, [OP.windowsClose]);
});

test('car at home: an old answer is not shown as the current one', async () => {
  const { platform } = fakePlatform();
  const acc = new FakeAccessory('home');
  acc.context.home = true;                                                // from before the restart
  const home = new PresenceAccessory(platform, acc as never, 'T', FENCE);
  const svc = acc.services.find((s) => s.UUID === hap.Service.OccupancySensor.UUID)!;
  await assert.rejects(read(svc, C.OccupancyDetected));
  home.updateLocation({ enabled: true, lat: 3, lng: 101 });
  assert.equal(await read(svc, C.OccupancyDetected), 1);
  const now = Date.now;
  Date.now = () => now() + 6 * 60_000;
  try {
    home.updateLocation({ enabled: false });
    await assert.rejects(read(svc, C.OccupancyDetected));
  } finally {
    Date.now = now;
  }
});
