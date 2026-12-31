import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import * as hapNs from '@homebridge/hap-nodejs';
import { OpenLinkoPlatform, type OpenLinkoConfig } from '../src/platform.js';
import type { Caps, Summary } from '../src/state.js';

const hap = (hapNs as unknown as { default?: typeof hapNs }).default ?? hapNs;
type Acc = InstanceType<typeof hap.Accessory> & { context: Record<string, unknown> };

/** Homebridge as the plugin sees it, with accessories that outlive a restart. */
class FakeHomebridge {
  readonly storage = mkdtempSync(join(tmpdir(), 'openlinko-'));
  readonly accessories = new Map<string, Acc>();
  readonly removed: string[] = [];
  lines: string[] = [];

  start(config: Record<string, unknown>): { stop: () => void } {
    const events = new EventEmitter();
    const api = {
      hap,
      user: { storagePath: () => this.storage },
      on: (e: string, f: () => void) => events.on(e, f),
      platformAccessory: function (name: string, uuid: string) {
        return Object.assign(new hap.Accessory(name, uuid), { context: {} });
      },
      registerPlatformAccessories: (_p: string, _n: string, list: Acc[]) => list.forEach((a) => this.accessories.set(a.UUID, a)),
      unregisterPlatformAccessories: (_p: string, _n: string, list: Acc[]) => list.forEach((a) => {
        this.accessories.delete(a.UUID);
        this.removed.push(String(a.context.kind));
      }),
    };
    const add = (m: string) => this.lines.push(m);
    const log = { info: add, warn: add, error: add, debug: add };
    const platform = new OpenLinkoPlatform(log as never, { platform: 'OpenLinko', ...config } as OpenLinkoConfig, api as never);
    for (const a of this.accessories.values()) {
      platform.configureAccessory(a as never);
    }
    events.emit('didFinishLaunching');
    return { stop: () => events.emit('shutdown') };
  }

  kinds(): string[] {
    return [...this.accessories.values()].map((a) => String(a.context.kind)).sort();
  }

  async until(what: () => boolean): Promise<void> {
    for (let i = 0; i < 100 && !what(); i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(what(), `timed out; log:\n${this.lines.join('\n')}`);
  }

  clean(): void {
    rmSync(this.storage, { recursive: true, force: true });
  }
}

const CAPS: Caps = { lock: true, find: true, ac: { switch: true, temp: true }, windows: { open: true, close: true, vent: true } };
const CAR: Summary = { vehicle: { vin: 'TESTVIN', model: 'Test' }, battery: 50, unlocked: false };

async function openLinko(state: { caps: Caps; summary: unknown }) {
  const server = createServer((req, res) => {
    const body = { '/api/controls': { caps: state.caps }, '/api/summary': state.summary }[String(req.url)];
    res.writeHead(body === undefined ? 404 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { host: '127.0.0.1', port: (server.address() as AddressInfo).port, close: () => {
    server.closeAllConnections();
    server.close();
  } };
}

test('one odd answer (no VIN, no capabilities) removes no tile and makes no new ones', async () => {
  const hb = new FakeHomebridge();
  const state: { caps: Caps; summary: unknown } = { caps: CAPS, summary: CAR };
  const ol = await openLinko(state);
  const config = { host: ol.host, port: ol.port };
  const built = () => hb.lines.some((l) => /Connected to OpenLinko/.test(l)) && hb.accessories.size > 0;
  try {
    let run = hb.start(config);
    await hb.until(() => built() && hb.accessories.size >= 8);
    run.stop();
    const ids = [...hb.accessories.keys()].sort();
    for (const odd of [{ caps: {}, summary: {} }, { caps: { lock: false }, summary: { vehicle: {} } }]) {
      Object.assign(state, odd);
      hb.lines = [];
      run = hb.start(config);
      await hb.until(built);
      await new Promise((r) => setTimeout(r, 50));
      run.stop();
      assert.deepEqual([...hb.accessories.keys()].sort(), ids);
      assert.deepEqual(hb.removed, []);
    }
    // a tile its owner turned off does go
    Object.assign(state, { caps: CAPS, summary: CAR });
    run = hb.start({ ...config, find: false });
    await hb.until(() => hb.removed.length > 0);
    run.stop();
    assert.deepEqual(hb.removed, ['find']);
  } finally {
    ol.close();
    hb.clean();
  }
});

test('a mistake in the home position keeps the tile', async () => {
  const hb = new FakeHomebridge();
  const ol = await openLinko({ caps: CAPS, summary: CAR });
  const config = { host: ol.host, port: ol.port };
  try {
    let run = hb.start({ ...config, home: { enabled: true, lat: 3, lng: 101 } });
    await hb.until(() => hb.accessories.size > 0);
    run.stop();
    // this OpenLinko has no location feature, so give the tile by hand
    const key = JSON.parse(readFileSync(join(hb.storage, 'homebridge-openlinko.json'), 'utf8')).key as string;
    const uuid = hap.uuid.generate(`homebridge-openlinko:${key}:home`);
    const acc = Object.assign(new hap.Accessory('Car Home', uuid), { context: { kind: 'home' } as Record<string, unknown> });
    acc.addService(new hap.Service.OccupancySensor('Car Home', ''));
    hb.accessories.set(uuid, acc as Acc);
    for (const home of [{ enabled: true, lat: 'x', lng: 101 }, { enabled: true, lat: 3, lng: 101 }]) {
      hb.lines = [];
      run = hb.start({ ...config, home });
      await hb.until(() => hb.lines.some((l) => /Connected/.test(l)));
      await new Promise((r) => setTimeout(r, 80));
      run.stop();
      assert.ok(hb.accessories.has(uuid), JSON.stringify(home));
    }
  } finally {
    ol.close();
    hb.clean();
  }
});

test('tiles from the last run say "No Response" until OpenLinko answers, and a tap fails', async () => {
  const hb = new FakeHomebridge();
  const acc = Object.assign(new hap.Accessory('Car', hap.uuid.generate('x')), { context: { kind: 'lock' } as Record<string, unknown> });
  const lock = acc.addService(new hap.Service.LockMechanism('Car', ''));
  lock.getCharacteristic(hap.Characteristic.LockCurrentState).updateValue(1);
  hb.accessories.set(acc.UUID, acc as Acc);
  const run = hb.start({ host: '127.0.0.1', port: 1 });
  try {
    type H = { handleGetRequest: () => Promise<unknown>; handleSetRequest: (v: unknown) => Promise<unknown> };
    await assert.rejects((lock.getCharacteristic(hap.Characteristic.LockCurrentState) as unknown as H).handleGetRequest());
    await assert.rejects((lock.getCharacteristic(hap.Characteristic.LockTargetState) as unknown as H).handleSetRequest(1));
    await hb.until(() => hb.lines.some((l) => /Can't reach OpenLinko/.test(l)));
  } finally {
    run.stop();
    hb.clean();
  }
});

test('wrong settings do not stop Homebridge', () => {
  for (const config of [
    { host: 'http://[bad' }, { host: 12, port: 'x' }, { url: 'http://me:pw@[bad' }, { carName: 5, password: 7 },
    { home: 'here' }, { home: { enabled: true, lat: 'x' } }, { defaultTemp: 'warm', lowBattery: 'low' }, { carName: null, host: null },
  ]) {
    const hb = new FakeHomebridge();
    hb.start({ port: 1, ...config }).stop();
    hb.clean();
  }
});
