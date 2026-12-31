import type { Characteristic, CharacteristicValue, PlatformAccessory, Service, WithUUID } from 'homebridge';
import { errText } from './client.js';
import type { OpenLinkoPlatform } from './platform.js';
import {
  OP, Pending, WINDOW_NAMES, anyDoorOpen, anyWindowOpen, atHome, controlError, decodeSetPoint, isCharging, snapTemp,
  sunroofState, tempOp, windowOpen, windowsVented,
  type Caps, type ControlResult, type Location, type Summary,
} from './state.js';

// A tap waits this long for its result, so Home is told when the command failed. Longer isn't possible: the
// car can take 20 s, and Home gives up after about 10. A failure after that puts the tile back (onDone).
const ANSWER_MS = 2_500;
const UNSEEN_MS = 5 * 60_000;   // no position for the car this long: nobody knows whether it is home
const HOLD_MS = 120_000;   // how long a commanded state wins over not-yet-updated telemetry
const LOCK_NAMES = ['Unlocked', 'Locked', 'Jammed', 'Unknown'];                 // LockCurrentState 0-3
const DOOR_NAMES = ['open', 'closed', 'opening', 'closing', 'stopped'];         // CurrentDoorState 0-4

/** Base: owns one PlatformAccessory, gets every summary, sends commands through the platform. */
export abstract class CarAccessory {
  protected readonly hap;
  protected readonly C;
  protected readonly S;

  constructor(protected readonly platform: OpenLinkoPlatform, readonly accessory: PlatformAccessory, protected readonly label: string) {
    this.hap = platform.api.hap;
    this.C = this.hap.Characteristic;
    this.S = this.hap.Service;
    const info = accessory.getService(this.S.AccessoryInformation) ?? accessory.addService(this.S.AccessoryInformation);
    info
      .setCharacteristic(this.C.Manufacturer, 'OpenLinko')
      .setCharacteristic(this.C.Model, platform.model || 'CarLinko car')
      .setCharacteristic(this.C.SerialNumber, `${platform.serial}-${accessory.context.kind as string}`)
      .setCharacteristic(this.C.FirmwareRevision, platform.version);
  }

  /** Get-or-add a service. The name is only set on creation, so a rename in Home sticks. */
  protected service(type: WithUUID<typeof Service>, name: string, subtype?: string): Service {
    const found = subtype ? this.accessory.getServiceById(type, subtype) : this.accessory.getService(type);
    if (found) {
      return found;
    }
    // every concrete HAP service takes (displayName?, subtype?); the base-class typing doesn't say so
    const Ctor = type as unknown as new (displayName: string, subtype?: string) => Service;
    const s = this.accessory.addService(new Ctor(name, subtype));
    if (!s.testCharacteristic(this.C.ConfiguredName)) {
      s.addOptionalCharacteristic(this.C.ConfiguredName);
    }
    s.setCharacteristic(this.C.ConfiguredName, name);
    return s;
  }

  /** For onGet: the latest summary, or "No Response" while OpenLinko is unreachable. */
  protected get s(): Summary {
    return this.platform.liveSummary();
  }

  abstract update(s: Summary): void;

  private readonly pushed = new Map<string, CharacteristicValue>();
  private readonly shown = new Map<string, [Service, CharType]>();

  protected failure(): Error {
    return new this.hap.HapStatusError(this.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  /** A value for Home. One the car did not report is "No Response", never a guess such as "closed". */
  protected known<T>(v: T | null | undefined): T {
    if (v === null || v === undefined) {
      throw this.failure();
    }
    return v;
  }

  /** OpenLinko has been silent for too long: everything this tile shows is "No Response" from now on. */
  unavailable(): void {
    for (const [svc, char] of this.shown.values()) {
      svc.updateCharacteristic(char, this.failure());
    }
  }

  /**
   * Tell HomeKit a characteristic's value. With `logStates` on, a change is also logged as what
   * Home now shows (the text a Home notification is based on), so a field test can be matched
   * against the phone afterwards instead of being reconstructed.
   */
  protected push(svc: Service, char: CharType, value: CharacteristicValue | null, describe?: (v: CharacteristicValue) => string): void {
    const key = `${svc.UUID}/${svc.subtype ?? ''}/${char.UUID}`;
    this.shown.set(key, [svc, char]);
    if (value === null) {
      svc.updateCharacteristic(char, this.failure());
      return;
    }
    svc.updateCharacteristic(char, value);
    if (!describe || !this.platform.logStates) {
      return;
    }
    const before = this.pushed.get(key);
    this.pushed.set(key, value);
    if (before !== value) {
      this.platform.log.info(`${this.label}: Home shows ${describe(value)}${before === undefined ? ' (start)' : ''}`);
    }
  }

  /**
   * A characteristic Home can write to. In read-only mode it loses its write permission, so Home
   * shows it as status only; otherwise the permission is put back (Homebridge restores the old
   * permissions from its accessory cache, so both ways must be set on every start).
   */
  protected control<T extends Characteristic>(c: T, alwaysReadOnly = false): T {
    const writes = new Set<string>([this.hap.Perms.PAIRED_WRITE, this.hap.Perms.TIMED_WRITE, this.hap.Perms.WRITE_RESPONSE]);
    const perms = (c.props.perms ?? [this.hap.Perms.PAIRED_READ, this.hap.Perms.NOTIFY]).filter((p) => !writes.has(p));
    if (!this.platform.readOnly && !alwaysReadOnly) {
      perms.push(this.hap.Perms.PAIRED_WRITE);
    }
    c.setProps({ perms });
    return c;
  }

  /** Refuses a tap that can't be carried out now, so Home doesn't show it as done. */
  protected refuse(what: string): Error | null {
    if (this.platform.readOnly) {
      this.platform.log.warn(`${this.label}: ${what} not sent: read-only mode is on in the plugin settings`);
      return new this.hap.HapStatusError(this.hap.HAPStatus.READ_ONLY_CHARACTERISTIC);
    }
    if (!this.platform.reachable) {
      this.platform.log.warn(`${this.label}: ${what} not sent: OpenLinko isn't answering`);
      return this.failure();
    }
    return null;
  }

  /**
   * Send a command. The promise is for Home: it fails when the command fails within ANSWER_MS, and is
   * fulfilled after that while the car is still busy. onDone always gets the verdict, also a late one,
   * and puts the tile back when it failed; failures are logged with OpenLinko's own reason.
   * Home sometimes asks twice; the client then shares the first command instead of sending a
   * second one, and the log says so rather than looking like two sends. Every command waits a
   * moment in the platform's gate, which drops whole-home commands (see gate.ts).
   */
  protected send(op: string, what: string, onDone: (ok: boolean, confirmed: boolean) => void,
    slot = String(this.accessory.context.kind)): Promise<void> {
    const no = this.refuse(what);
    if (no) {
      onDone(false, false);
      return Promise.reject(no);
    }
    return new Promise<void>((resolve, reject) => {
      const busy = setTimeout(resolve, ANSWER_MS);
      const done = (ok: boolean, confirmed: boolean) => {
        clearTimeout(busy);
        onDone(ok, confirmed);
        if (ok) {
          resolve();
        } else {
          reject(this.failure());
        }
      };
      this.platform.dispatch(this.accessory.UUID, this.label,
        () => this.sendNow(op, what, done, slot), () => done(false, false));
    });
  }

  private sendNow(op: string, what: string, onDone: (ok: boolean, confirmed: boolean) => void, slot: string): void {
    const dup = this.platform.client.isQueued(op, slot);
    this.platform.log.info(`${this.label}: ${what}${dup ? ' (already on its way, not sent again)' : ''}`);
    this.platform.client.control(op, slot).then(
      (r: ControlResult) => {
        if (dup) {
          // the first request logs the result
        } else if (r.ok) {
          this.platform.log.info(`${this.label}: ${what} — ${r.confirmed ? 'done' : 'sent (the car did not confirm yet)'}`);
        } else {
          this.platform.log.warn(`${this.label}: ${what} failed — ${controlError(r)}`);
        }
        onDone(!!r.ok, !!r.confirmed);
        this.platform.refreshSoon();
      },
      (e: unknown) => {
        if (!dup) {
          this.platform.log.error(`${this.label}: ${what} failed — ${errText(e)}`);
        }
        onDone(false, false);
      },
    );
  }
}

type CharType = WithUUID<new () => Characteristic>;

// ---------------------------------------------------------------------------------------------

/** Lock tile: lock/unlock, plus the drive battery (level, charging, low) on the same accessory. */
export class LockAccessory extends CarAccessory {
  private readonly lock: Service;
  private readonly battery: Service;
  private readonly target = new Pending<number>(HOLD_MS);
  private readonly current = new Pending<number>(HOLD_MS);

  constructor(platform: OpenLinkoPlatform, accessory: PlatformAccessory, label: string) {
    super(platform, accessory, label);
    const { C } = this;
    this.lock = this.service(this.S.LockMechanism, label);
    this.lock.getCharacteristic(C.LockCurrentState).onGet(() => this.currentState(this.s));
    this.control(this.lock.getCharacteristic(C.LockTargetState))
      .onGet(() => this.known(this.targetState(this.s)))
      .onSet((v) => this.setTarget(v));
    this.battery = this.service(this.S.Battery, `${platform.carName} Battery`);
    this.battery.getCharacteristic(C.BatteryLevel).onGet(() => this.known(this.level(this.s)));
    this.battery.getCharacteristic(C.ChargingState).onGet(() => this.known(this.charging(this.s)));
    this.battery.getCharacteristic(C.StatusLowBattery).onGet(() => this.known(this.low(this.s)));
  }

  private actual(s: Summary): number | null {
    const { C } = this;
    if (s.unlocked === true) {
      return C.LockCurrentState.UNSECURED;
    }
    if (s.unlocked === false) {
      return C.LockCurrentState.SECURED;
    }
    return null;
  }

  private currentState(s: Summary): number {
    return this.current.target(this.actual(s)) ?? this.C.LockCurrentState.UNKNOWN;
  }

  private targetState(s: Summary): number | null {
    const cur = this.currentState(s);
    return this.target.target(cur === this.C.LockCurrentState.UNKNOWN ? null : cur);
  }

  private level(s: Summary): number | null {
    return typeof s.battery === 'number' ? Math.max(0, Math.min(100, s.battery)) : null;
  }

  private charging(s: Summary): number | null {
    const on = isCharging(s);
    return on === null ? null : on ? this.C.ChargingState.CHARGING : this.C.ChargingState.NOT_CHARGING;
  }

  private low(s: Summary): number | null {
    const { C } = this;
    const level = this.level(s);
    return level === null ? null : level < this.platform.lowBattery
      ? C.StatusLowBattery.BATTERY_LEVEL_LOW : C.StatusLowBattery.BATTERY_LEVEL_NORMAL;
  }

  private setTarget(v: CharacteristicValue): Promise<void> {
    const { C } = this;
    const lock = v === C.LockTargetState.SECURED;
    this.target.set(v as number);
    return this.send(lock ? OP.lock : OP.unlock, lock ? 'lock' : 'unlock', (ok, confirmed) => {
      if (!ok) {
        this.target.clear();
        this.current.clear();
      } else if (confirmed) {
        // the car itself said done: show it now rather than waiting for its next status push
        this.current.set(lock ? C.LockCurrentState.SECURED : C.LockCurrentState.UNSECURED);
      }
      this.update(this.platform.summary);
    });
  }

  update(s: Summary): void {
    const { C } = this;
    // Target first, then current. The other way round, Home briefly sees e.g. "current locked,
    // target unlocked" (an unlock in progress) whenever the car locks itself, and its notification
    // came out as "was unlocked". The liftgate below has always done it in this order.
    this.push(this.lock, C.LockTargetState, this.targetState(s),
      (v) => `lock target ${v === C.LockTargetState.SECURED ? 'Locked' : 'Unlocked'}`);
    this.push(this.lock, C.LockCurrentState, this.currentState(s), (v) => `lock ${LOCK_NAMES[Number(v)] ?? v}`);
    this.push(this.battery, C.BatteryLevel, this.level(s));
    this.push(this.battery, C.ChargingState, this.charging(s));
    this.push(this.battery, C.StatusLowBattery, this.low(s));
  }
}

// ---------------------------------------------------------------------------------------------

/** A/C as a heater-cooler: on/off + set-point. The car reports no cabin temperature, so the
 *  "current temperature" shows the set-point. */
export class ClimateAccessory extends CarAccessory {
  private readonly svc: Service;
  private readonly active = new Pending<number>(HOLD_MS);
  private readonly wanted = new Pending<number>(HOLD_MS);
  private setPoint: number;
  private tempTimer?: NodeJS.Timeout;

  constructor(platform: OpenLinkoPlatform, accessory: PlatformAccessory, label: string, private readonly caps: Caps['ac']) {
    super(platform, accessory, label);
    const { C } = this;
    this.setPoint = snapTemp(platform.defaultTemp, caps);
    const min = caps?.min ?? 15.5;
    const max = caps?.max ?? 30.5;
    const step = caps?.step || 0.5;
    this.svc = this.service(this.S.HeaterCooler, label);
    this.control(this.svc.getCharacteristic(C.Active))
      .onGet(() => this.known(this.activeState(this.s)))
      .onSet((v) => this.setActive(v));
    this.svc.getCharacteristic(C.CurrentHeaterCoolerState).onGet(() => this.known(this.coolerState(this.s)));
    this.control(this.svc.getCharacteristic(C.TargetHeaterCoolerState))
      .updateValue(C.TargetHeaterCoolerState.COOL)   // value first, or HAP warns the default AUTO is invalid
      .setProps({ validValues: [C.TargetHeaterCoolerState.COOL] })
      .onGet(() => C.TargetHeaterCoolerState.COOL)
      .onSet(() => undefined);
    this.svc.getCharacteristic(C.CurrentTemperature)
      .setProps({ minValue: 0, maxValue: 50, minStep: 0.5 })
      .onGet(() => this.temp(this.s));
    const thr = this.svc.getCharacteristic(C.CoolingThresholdTemperature);
    thr.updateValue(this.setPoint);                     // HAP's default 10 is below the car's minimum
    thr.setProps({ minValue: min, maxValue: max, minStep: step });
    thr.onGet(() => this.temp(this.s)).onSet((v) => this.setTemp(v));
    this.control(thr, caps?.temp === false);
  }

  private actual(s: Summary): number | null {
    if (s.ac_on === true) {
      return this.C.Active.ACTIVE;
    }
    if (s.ac_on === false) {
      return this.C.Active.INACTIVE;
    }
    return null;
  }

  private activeState(s: Summary): number | null {
    return this.active.target(this.actual(s));
  }

  private coolerState(s: Summary): number | null {
    const { C } = this;
    return this.actual(s) === null ? null : s.ac_on ? C.CurrentHeaterCoolerState.COOLING : C.CurrentHeaterCoolerState.INACTIVE;
  }

  private temp(s: Summary): number {
    const reported = decodeSetPoint(s.ac_temp_c);
    return snapTemp(this.wanted.target(reported === null ? null : snapTemp(reported, this.caps)) ?? this.setPoint, this.caps);
  }

  private async setActive(v: CharacteristicValue): Promise<void> {
    const on = v === this.C.Active.ACTIVE;
    if (this.activeState(this.platform.summary) === v && !this.active.active) {
      return;   // Home re-sends Active alongside a temperature change; don't toggle the car twice
    }
    this.active.set(v as number);
    await this.send(on ? OP.acOn : OP.acOff, on ? 'A/C on' : 'A/C off', (ok) => {
      if (!ok) {
        this.active.clear();
      }
      this.update(this.platform.summary);
    });
  }

  private setTemp(v: CharacteristicValue): void {
    const c = snapTemp(Number(v), this.caps);
    const no = this.refuse(`A/C to ${c} °C`);
    if (no) {
      throw no;
    }
    this.setPoint = c;
    this.wanted.set(c);
    // The slider sends a value per step while dragging: send only where it comes to rest.
    clearTimeout(this.tempTimer);
    this.tempTimer = setTimeout(() => {
      this.send(tempOp(c), `A/C to ${c} °C`, (ok) => {
        if (!ok) {
          this.wanted.clear();
        }
        this.update(this.platform.summary);
      }, 'climate-temp').catch(() => undefined);   // logged, and the tile put back, by now. Own slot: never replaces a queued A/C on/off
    }, 2_000);
  }

  update(s: Summary): void {
    const { C } = this;
    const reported = decodeSetPoint(s.ac_temp_c);
    if (reported !== null && !this.wanted.active) {
      this.setPoint = snapTemp(reported, this.caps);
    }
    this.push(this.svc, C.Active, this.activeState(s), (v) => `A/C ${v === C.Active.ACTIVE ? 'on' : 'off'}`);
    this.push(this.svc, C.CurrentHeaterCoolerState, this.coolerState(s));
    this.push(this.svc, C.CurrentTemperature, this.temp(s));
    this.push(this.svc, C.CoolingThresholdTemperature, this.temp(s));
  }
}

// ---------------------------------------------------------------------------------------------

/** Find car (horn + lights) as a switch that turns itself back off. */
export class FindAccessory extends CarAccessory {
  private readonly svc: Service;

  constructor(platform: OpenLinkoPlatform, accessory: PlatformAccessory, label: string) {
    super(platform, accessory, label);
    this.svc = this.service(this.S.Switch, label);
    this.control(this.svc.getCharacteristic(this.C.On))
      .onGet(() => false)
      .onSet((v) => {
        if (!v) {
          return undefined;
        }
        setTimeout(() => this.svc.updateCharacteristic(this.C.On, false), 1_500);
        return this.send(OP.find, 'find car (horn and lights)', () => undefined);
      });
  }

  update(): void {
    // stateless
  }
}

// ---------------------------------------------------------------------------------------------

/**
 * Open/close tile (a HomeKit window, 0 or 100 only) for something the car moves as a whole: all
 * windows, or the sunroof. A tap opens or closes it; there's no slider to guess positions with.
 */
abstract class OpenCloseAccessory extends CarAccessory {
  protected readonly svc: Service;
  private readonly target = new Pending<number>(HOLD_MS);

  constructor(platform: OpenLinkoPlatform, accessory: PlatformAccessory, label: string,
    private readonly cmd: { open: string; close: string; thing: string; slot: string }) {
    super(platform, accessory, label);
    const { C } = this;
    this.svc = this.service(this.S.Window, label);
    this.svc.getCharacteristic(C.CurrentPosition).setProps({ minStep: 100 }).onGet(() => this.known(this.current(this.s)));
    this.control(this.svc.getCharacteristic(C.TargetPosition))
      .setProps({ minStep: 100 })
      .onGet(() => this.known(this.targetPos(this.s)))
      .onSet((v) => this.setTarget(Number(v) >= 50 ? 100 : 0));
    this.svc.getCharacteristic(C.PositionState).onGet(() => this.known(this.posState(this.s)));
  }

  /** true = open (anything but fully closed), false = closed, null = unknown. */
  protected abstract isOpen(s: Summary): boolean | null;

  private current(s: Summary): number | null {
    const o = this.isOpen(s);
    return o === null ? null : o ? 100 : 0;
  }

  private targetPos(s: Summary): number | null {
    return this.target.target(this.current(s));
  }

  private posState(s: Summary): number | null {
    const { C } = this;
    const cur = this.current(s);
    const tgt = this.targetPos(s);
    if (cur === null || tgt === null) {
      return null;
    }
    return tgt > cur ? C.PositionState.INCREASING : tgt < cur ? C.PositionState.DECREASING : C.PositionState.STOPPED;
  }

  private setTarget(pos: number): Promise<void> {
    const open = pos === 100;
    this.target.set(pos);
    return this.send(open ? this.cmd.open : this.cmd.close, `${open ? 'open' : 'close'} the ${this.cmd.thing}`, (ok) => {
      if (!ok) {
        this.target.clear();
      }
      this.update(this.platform.summary);
    }, this.cmd.slot);
  }

  update(s: Summary): void {
    const { C } = this;
    // target before current, as for the lock: no momentary "moving the other way" in Home
    this.push(this.svc, C.TargetPosition, this.targetPos(s));
    this.push(this.svc, C.CurrentPosition, this.current(s), (v) => `${this.cmd.thing} ${v === 100 ? 'open' : 'closed'}`);
    this.push(this.svc, C.PositionState, this.posState(s));
  }
}

/** All windows together: the car has no per-window command. */
export class WindowsAccessory extends OpenCloseAccessory {
  constructor(platform: OpenLinkoPlatform, accessory: PlatformAccessory, label: string) {
    super(platform, accessory, label, { open: OP.windowsOpen, close: OP.windowsClose, thing: 'windows', slot: 'windows' });
  }

  protected isOpen(s: Summary): boolean | null {
    return anyWindowOpen(s.window_state);
  }
}

export class SunroofAccessory extends OpenCloseAccessory {
  constructor(platform: OpenLinkoPlatform, accessory: PlatformAccessory, label: string) {
    super(platform, accessory, label, { open: OP.sunroofOpen, close: OP.sunroofClose, thing: 'sunroof', slot: 'sunroof' });
  }

  protected isOpen(s: Summary): boolean | null {
    const r = sunroofState(s.sunroof);
    return r === null ? null : r !== 'closed';
  }
}

// ---------------------------------------------------------------------------------------------

/**
 * A switch for a car mode that's undone by closing: Windows Vent (on = vent all, off = close all)
 * and Sunroof Tilt (on = tilt, off = close). It shares its slot with the matching open/close tile,
 * so the newest of the two wins if both are tapped quickly.
 */
export class ModeSwitchAccessory extends CarAccessory {
  private readonly svc: Service;
  private readonly target = new Pending<boolean>(HOLD_MS);

  constructor(platform: OpenLinkoPlatform, accessory: PlatformAccessory, label: string,
    private readonly m: { on: string; off: string; onWhat: string; offWhat: string; slot: string; isOn: (s: Summary) => boolean | null }) {
    super(platform, accessory, label);
    this.svc = this.service(this.S.Switch, label);
    this.control(this.svc.getCharacteristic(this.C.On))
      .onGet(() => this.known(this.state(this.s)))
      .onSet((v) => this.set(!!v));
  }

  private state(s: Summary): boolean | null {
    return this.target.target(this.m.isOn(s));
  }

  private async set(on: boolean): Promise<void> {
    // "off" closes the windows or the roof. When they aren't vented or tilted there is nothing to undo, and
    // a scene that switches this off must not close windows that are open for another reason.
    const now = this.state(this.platform.summary);
    if (!on && now === null) {
      this.platform.log.warn(`${this.label}: ${this.m.offWhat} not sent: the car hasn't reported what is open`);
      throw this.failure();
    }
    if (!on && !now) {
      return;
    }
    this.target.set(on);
    await this.send(on ? this.m.on : this.m.off, on ? this.m.onWhat : this.m.offWhat, (ok) => {
      if (!ok) {
        this.target.clear();
      }
      this.update(this.platform.summary);
    }, this.m.slot);
  }

  update(s: Summary): void {
    this.push(this.svc, this.C.On, this.state(s), (v) => `${v ? 'on' : 'off'}`);
  }
}

export function windowsVentSwitch(platform: OpenLinkoPlatform, accessory: PlatformAccessory, label: string): ModeSwitchAccessory {
  return new ModeSwitchAccessory(platform, accessory, label, {
    on: OP.windowsVent, off: OP.windowsClose, onWhat: 'vent the windows', offWhat: 'close the windows',
    slot: 'windows', isOn: (s) => windowsVented(s.window_state),
  });
}

export function sunroofTiltSwitch(platform: OpenLinkoPlatform, accessory: PlatformAccessory, label: string): ModeSwitchAccessory {
  return new ModeSwitchAccessory(platform, accessory, label, {
    on: OP.sunroofTilt, off: OP.sunroofClose, onWhat: 'tilt the sunroof', offWhat: 'close the sunroof',
    slot: 'sunroof', isOn: (s) => {
      const r = sunroofState(s.sunroof);
      return r === null ? null : r === 'tilt';
    },
  });
}

// ---------------------------------------------------------------------------------------------

/** Each window's state as a contact sensor (read-only): "open" when it isn't fully closed. */
export class WindowStatusAccessory extends CarAccessory {
  private readonly sensors: Service[];

  constructor(platform: OpenLinkoPlatform, accessory: PlatformAccessory, label: string) {
    super(platform, accessory, label);
    this.sensors = WINDOW_NAMES.map((name, i) => {
      const svc = this.service(this.S.ContactSensor, `${name} Window`, `window-${i}`);
      svc.getCharacteristic(this.C.ContactSensorState).onGet(() => this.known(this.state(this.s, i)));
      return svc;
    });
  }

  private state(s: Summary, i: number): number | null {
    const { C } = this;
    const open = windowOpen(s.window_state, i);
    return open === null ? null : open ? C.ContactSensorState.CONTACT_NOT_DETECTED : C.ContactSensorState.CONTACT_DETECTED;
  }

  update(s: Summary): void {
    const { C } = this;
    this.sensors.forEach((svc, i) => this.push(svc, C.ContactSensorState, this.state(s, i),
      (v) => `${WINDOW_NAMES[i]} window ${v === C.ContactSensorState.CONTACT_DETECTED ? 'closed' : 'open'}`));
  }
}

/** "Charging" as an occupancy sensor: detected while the car charges. For automations. */
export class ChargingAccessory extends CarAccessory {
  private readonly svc: Service;

  constructor(platform: OpenLinkoPlatform, accessory: PlatformAccessory, label: string) {
    super(platform, accessory, label);
    this.svc = this.service(this.S.OccupancySensor, label);
    this.svc.getCharacteristic(this.C.OccupancyDetected).onGet(() => this.known(this.state(this.s)));
  }

  private state(s: Summary): number | null {
    const { C } = this;
    const on = isCharging(s);
    return on === null ? null : on ? C.OccupancyDetected.OCCUPANCY_DETECTED : C.OccupancyDetected.OCCUPANCY_NOT_DETECTED;
  }

  update(s: Summary): void {
    const { C } = this;
    this.push(this.svc, C.OccupancyDetected, this.state(s),
      (v) => (v === C.OccupancyDetected.OCCUPANCY_DETECTED ? 'charging' : 'not charging'));
  }
}

// ---------------------------------------------------------------------------------------------

/** Power liftgate / boot as a garage door (so Home asks for Face ID before opening it). */
export class LiftgateAccessory extends CarAccessory {
  private readonly svc: Service;
  private readonly target = new Pending<number>(HOLD_MS);

  constructor(platform: OpenLinkoPlatform, accessory: PlatformAccessory, label: string) {
    super(platform, accessory, label);
    const { C } = this;
    this.svc = this.service(this.S.GarageDoorOpener, label);
    this.svc.getCharacteristic(C.CurrentDoorState).onGet(() => this.known(this.currentState(this.s)));
    this.control(this.svc.getCharacteristic(C.TargetDoorState))
      .onGet(() => this.known(this.targetState(this.s)))
      .onSet((v) => this.setTarget(v));
    // HomeKit wants this one on every garage door. The car reports no obstruction, only a refused command
    this.svc.getCharacteristic(C.ObstructionDetected).onGet(() => {
      this.known(this.actual(this.s));
      return false;
    });
  }

  private actual(s: Summary): number | null {
    const { C } = this;
    return s.trunk_open === true ? C.TargetDoorState.OPEN : s.trunk_open === false ? C.TargetDoorState.CLOSED : null;
  }

  private targetState(s: Summary): number | null {
    return this.target.target(this.actual(s));
  }

  private currentState(s: Summary): number | null {
    const { C } = this;
    const a = this.actual(s);
    const t = this.targetState(s);
    if (a === null) {
      return null;
    }
    if (a !== t) {
      return t === C.TargetDoorState.OPEN ? C.CurrentDoorState.OPENING : C.CurrentDoorState.CLOSING;
    }
    return a === C.TargetDoorState.OPEN ? C.CurrentDoorState.OPEN : C.CurrentDoorState.CLOSED;
  }

  private setTarget(v: CharacteristicValue): Promise<void> {
    const open = v === this.C.TargetDoorState.OPEN;
    this.target.set(v as number);
    return this.send(open ? OP.liftgateOpen : OP.liftgateClose, open ? 'open the liftgate' : 'close the liftgate', (ok) => {
      if (!ok) {
        this.target.clear();
      }
      this.update(this.platform.summary);
    });
  }

  update(s: Summary): void {
    this.push(this.svc, this.C.TargetDoorState, this.targetState(s));
    this.push(this.svc, this.C.CurrentDoorState, this.currentState(s), (v) => `liftgate ${DOOR_NAMES[Number(v)] ?? v}`);
  }
}

// ---------------------------------------------------------------------------------------------

/** Any door (or the boot) open, as a contact sensor. */
export class DoorsAccessory extends CarAccessory {
  private readonly svc: Service;

  constructor(platform: OpenLinkoPlatform, accessory: PlatformAccessory, label: string) {
    super(platform, accessory, label);
    this.svc = this.service(this.S.ContactSensor, label);
    this.svc.getCharacteristic(this.C.ContactSensorState).onGet(() => this.known(this.state(this.s)));
  }

  private state(s: Summary): number | null {
    const { C } = this;
    const open = s.trunk_open === true ? true : anyDoorOpen(s.doors);
    return open === null ? null : open ? C.ContactSensorState.CONTACT_NOT_DETECTED : C.ContactSensorState.CONTACT_DETECTED;
  }

  update(s: Summary): void {
    const { C } = this;
    this.push(this.svc, C.ContactSensorState, this.state(s),
      (v) => `doors ${v === C.ContactSensorState.CONTACT_DETECTED ? 'closed' : 'open'}`);
  }
}

// ---------------------------------------------------------------------------------------------

/** "Car at home": an occupancy sensor fed by OpenLinko's location feature + a home geofence. */
export class PresenceAccessory extends CarAccessory {
  private readonly svc: Service;
  private home: boolean | null = null;   // from the last run until there is a position: only to judge the edge of the circle
  private seenAt = 0;                    // when OpenLinko last gave a position

  constructor(platform: OpenLinkoPlatform, accessory: PlatformAccessory, label: string,
    private readonly fence: { lat: number; lng: number; radius: number }) {
    super(platform, accessory, label);
    this.svc = this.service(this.S.OccupancySensor, label);
    this.svc.getCharacteristic(this.C.OccupancyDetected).onGet(() => this.known(this.state()));
    if (typeof accessory.context.home === 'boolean') {
      this.home = accessory.context.home;
    }
  }

  private state(): number | null {
    const { C } = this;
    return Date.now() - this.seenAt > UNSEEN_MS ? null : this.home ? C.OccupancyDetected.OCCUPANCY_DETECTED : C.OccupancyDetected.OCCUPANCY_NOT_DETECTED;
  }

  updateLocation(loc: Location): void {
    const next = atHome(loc, this.fence, this.home);
    if (next !== null) {
      this.seenAt = Date.now();
      if (this.home !== null && next !== this.home) {
        this.platform.log.info(`${this.label}: ${next ? 'the car is home' : 'the car left home'}`);
      }
      this.home = next;
      this.accessory.context.home = next;
    }
    this.show();
  }

  /** Also called when there is no position, so an old one doesn't stay on show. */
  show(): void {
    this.push(this.svc, this.C.OccupancyDetected, this.state());
  }

  update(): void {
    // driven by updateLocation
  }
}
