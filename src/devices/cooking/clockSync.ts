/**
 * Keeps the clock on LG ovens/ranges and microwaves set.
 *
 * LG cooking appliances lose their clock after a power cut and never follow
 * daylight-saving changes on their own; the ThinQ app has a "set the time"
 * button that sends the phone's time through the SetPreference command. This
 * module sends the same command:
 *  - shortly after Homebridge starts,
 *  - when the appliance comes back online (e.g. after a power cut),
 *  - when the appliance reports its clock is not set (microwaves report this),
 *  - after the appliance's time zone changes its UTC offset (DST),
 *  - once a day at night, to correct drift,
 *  - and on demand from a HomeKit switch.
 */
import { DateTime } from 'luxon';
import type { CharacteristicValue, Logger, PlatformAccessory } from 'homebridge';
import type { AccessoryContext } from '../../baseDevice.js';
import type { Device } from '../../models/Device.js';
import { type DeviceModel, ValueType } from '../../models/DeviceModel.js';
import type { LGThinQHomebridgePlatform } from '../../platform.js';
import { normalizeBoolean } from '../../helper.js';
import { ONE_HOUR_MS, ONE_MINUTE_MS, ONE_SECOND_MS } from '../../lib/constants.js';
import { createSwitch, resetMomentarySwitch } from './services.js';

/** Names of the clock fields inside the SetPreference `ovenState` payload. */
export interface ClockFields {
  hour: string;
  minute: string;
  second?: string;
}

export const OVEN_CLOCK_FIELDS: ClockFields = {
  hour: 'settingOvenClockTimeHour',
  minute: 'settingOvenClockTimeMinute',
};

export const MICROWAVE_CLOCK_FIELDS: ClockFields = {
  hour: 'mwoSettingClockSetTimeHour',
  minute: 'mwoSettingClockSetTimeMin',
  second: 'mwoSettingClockSetTimeSec',
};

export const CLOCK_SYNC_CTRL_KEY = 'SetPreference';
/** Value for settings we do not want to change and whose current value is unknown. */
const NOT_SET = 'NOT_SET';
const REMOTE_SETTING = 'REMOTE_SETTING';
/** Command header fields: REMOTE_SETTING unless the model's template fixes them. */
const CMD_OPTION_KEYS: ReadonlySet<string> = new Set(['cmdOptionContentsType', 'cmdOptionDataLength']);
/** A `{{ValueName}}` slot in a command template, to be filled in by the sender. */
const PLACEHOLDER = /^\{\{(.+)\}\}$/;

export const STARTUP_DELAY_MS = ONE_MINUTE_MS;
export const CHECK_INTERVAL_MS = 5 * ONE_MINUTE_MS;
/** Wait after a reconnect / "clock unset" report before sending, so the appliance settles. */
export const EVENT_DELAY_MS = 30 * ONE_SECOND_MS;
/** The daily sync runs at the first check after this local hour. */
export const DAILY_SYNC_HOUR = 3;
/** After any sync attempt, ignore "clock not set" reports for this long (doubles after each sync they cause). */
export const UNSET_RECHECK_MS = 10 * ONE_MINUTE_MS;
/** Stop reacting to "clock not set" after this many syncs in a row did not clear it. */
export const MAX_UNSET_SYNCS = 4;
const RETRY_BASE_MS = 15 * ONE_MINUTE_MS;
const RETRY_MAX_MS = 6 * ONE_HOUR_MS;

export type SyncReason = 'startup' | 'reconnected' | 'clock not set' | 'time change' | 'daily' | 'manual';

export interface WallTime {
  hour: number;
  minute: number;
  second: number;
}

type Dict = Record<string, unknown>;

function asDict(value: unknown): Dict | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Dict) : undefined;
}

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

function placeholderName(value: unknown): string | undefined {
  return typeof value === 'string' ? PLACEHOLDER.exec(value)?.[1] : undefined;
}

/**
 * The SetPreference template for `stateKey` from the model JSON, or null when the
 * model does not declare one. Models declare it under `data` or `dataForm`, with
 * or without an `action` wrapper.
 */
export function getPreferenceTemplate(model: Dict | undefined, stateKey = 'ovenState'): Dict | null {
  const control = asDict(model?.ControlWifi);
  const action = asDict(control?.action) ?? control;
  const pref = asDict(action?.[CLOCK_SYNC_CTRL_KEY]);
  return asDict(asDict(pref?.data)?.[stateKey]) ?? asDict(asDict(pref?.dataForm)?.[stateKey]) ?? null;
}

/**
 * Convert a 0-23 hour to what the appliance accepts. Most take 0-23, but some
 * microwaves declare a 0-11 (or 1-12) range for the hour field.
 */
export function encodeHour(hour: number, max: number | undefined): number {
  if (max === 11) {
    return hour % 12;
  }
  if (max === 12) {
    return hour % 12 || 12;
  }
  return hour;
}

/** The largest hour the model accepts, when it declares a range for the hour field. */
function hourRangeMax(model: DeviceModel, names: string[]): number | undefined {
  for (const name of names) {
    try {
      const spec = model.value(name);
      if (spec?.type === ValueType.Range && typeof spec.max === 'number') {
        return spec.max;
      }
    } catch {
      // a value type DeviceModel does not know: try the next name
    }
  }
  return undefined;
}

/** What is needed to build a model's clock command. */
export interface ClockCommand {
  stateKey: string;
  template: Dict;
  fields: ClockFields;
  /** False when the appliance starts the minute as the command lands. */
  hasSeconds: boolean;
  /** Upper bound of the hour field, when the model declares one. */
  hourMax: number | undefined;
}

/** Work out the clock command for a model, or null when the model cannot set the clock. */
export function resolveClockCommand(model: DeviceModel | undefined, fields: ClockFields, stateKey = 'ovenState'): ClockCommand | null {
  const template = getPreferenceTemplate(asDict(model?.data), stateKey);
  if (!model || !template || !(fields.hour in template) || !(fields.minute in template)) {
    return null;
  }
  // The `Value` table names the field as the template's placeholder does, else usually capitalised.
  const capitalised = fields.hour.charAt(0).toUpperCase() + fields.hour.slice(1);
  const names = [placeholderName(template[fields.hour]), fields.hour, capitalised, `${stateKey}.${fields.hour}`];
  return {
    stateKey,
    template,
    fields,
    hasSeconds: !!fields.second && fields.second in template,
    hourMax: hourRangeMax(model, names.filter(name => name !== undefined)),
  };
}

/**
 * Build the SetPreference payload that sets the clock and leaves every other
 * setting as it is: what the template fixes, else the current reported value,
 * else NOT_SET.
 */
export function buildClockPayload(command: ClockCommand, state: Dict | undefined, time: WallTime): Dict {
  const { template, fields } = command;
  const payload: Dict = {};
  for (const [key, templated] of Object.entries(template)) {
    if (key === fields.hour) {
      payload[key] = encodeHour(time.hour, command.hourMax);
    } else if (key === fields.minute) {
      payload[key] = time.minute;
    } else if (key === fields.second) {
      payload[key] = time.second;
    } else if (!isBlank(templated) && placeholderName(templated) === undefined) {
      payload[key] = templated;
    } else if (CMD_OPTION_KEYS.has(key)) {
      payload[key] = REMOTE_SETTING;
    } else {
      payload[key] = isBlank(state?.[key]) ? NOT_SET : state?.[key];
    }
  }
  return payload;
}

/** True when the appliance reports that its clock is not set (microwaves do; ranges do not). */
export function isClockUnset(state: Dict | undefined): boolean {
  return state?.LWOClockSet === 'UNSET';
}

export interface ScheduleState {
  lastSyncAt: DateTime | null;
  lastOffset: number | null;
  pending: SyncReason | null;
}

/** Decide whether a sync is due now, and why. Pure, for testing. */
export function dueReason(state: ScheduleState, now: DateTime): SyncReason | null {
  if (state.pending) {
    return state.pending;
  }
  if (!state.lastSyncAt) {
    return 'startup';
  }
  if (state.lastOffset !== null && now.offset !== state.lastOffset) {
    return 'time change';
  }
  const last = state.lastSyncAt.setZone(now.zone);
  if (now.hour >= DAILY_SYNC_HOUR && now.startOf('day') > last.startOf('day')) {
    return 'daily';
  }
  return null;
}

export function retryDelayMs(failures: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** Math.max(0, failures - 1), RETRY_MAX_MS);
}

/** How long to ignore "clock not set" reports after `unsetSyncs` syncs did not clear them. */
export function unsetRecheckMs(unsetSyncs: number): number {
  return Math.min(UNSET_RECHECK_MS * 2 ** unsetSyncs, RETRY_MAX_MS);
}

export interface ClockSyncOptions {
  platform: LGThinQHomebridgePlatform;
  logger: Logger;
  device: () => Device;
  fields: ClockFields;
  /** The snapshot key holding the appliance state (ovenState). */
  stateKey: string;
  /** True while cooking: the clock is not touched then. */
  isBusy: () => boolean;
  /**
   * Sends the command the way the appliance's other commands are sent (its command gate).
   * Resolves to false when the command was dropped because another one is in flight.
   */
  runCommand?: (command: () => Promise<void>) => Promise<boolean>;
  /** For tests. */
  now?: () => DateTime;
}

export class ClockSync {
  private lastSyncAt: DateTime | null = null;
  private lastOffset: number | null = null;
  private pending: SyncReason | null = null;
  private failures = 0;
  /** Back-off after a failed command. */
  private retryAt = 0;
  /** Nothing is sent before this, so the appliance can settle after an event. */
  private settleUntil = 0;
  /** Syncs in a row that "clock not set" reports caused. */
  private unsetSyncs = 0;
  private unsetRecheckAt = 0;
  private unsetGaveUp = false;
  private inFlight = false;
  private stopped = false;
  private unsupported = false;
  private lastOnline: boolean | undefined;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private soonTimer: ReturnType<typeof setTimeout> | null = null;
  private cancelWait: (() => void) | null = null;
  private offlineLogged = false;

  constructor(private readonly options: ClockSyncOptions) {}

  private get name(): string {
    return this.options.device().name;
  }

  /**
   * The appliance's live online state. The snapshot is kept up to date by status
   * updates; the device's own `online` is from discovery and goes stale.
   */
  private get online(): boolean | undefined {
    const device = this.options.device();
    return device.snapshot?.online ?? device.data?.online;
  }

  private get state(): Dict | undefined {
    return asDict(this.options.device().snapshot?.[this.options.stateKey]);
  }

  /** Current wall-clock time in the appliance's own time zone (falls back to the host's). */
  now(): DateTime {
    if (this.options.now) {
      return this.options.now();
    }
    const zone = this.options.device().data?.timezoneCode;
    const local = DateTime.now();
    const zoned = zone ? local.setZone(zone) : local;
    return zoned.isValid ? zoned : local;
  }

  start(): void {
    this.clearTimers();
    this.stopped = false;
    this.lastOnline = this.online;
    this.schedule(STARTUP_DELAY_MS);
    this.intervalTimer = setInterval(() => void this.check(), CHECK_INTERVAL_MS);
  }

  /** Stop for good: no timer is left and nothing more is sent, even by a sync that is waiting to send. */
  stop(): void {
    this.stopped = true;
    this.clearTimers();
  }

  private clearTimers(): void {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    if (this.soonTimer) {
      clearTimeout(this.soonTimer);
      this.soonTimer = null;
    }
    this.cancelWait?.();
  }

  /** Call whenever a new snapshot has been merged into the device. */
  onSnapshot(): void {
    if (this.stopped || this.unsupported) {
      return;
    }
    const online = this.online;
    const cameBack = online === true && this.lastOnline === false;
    if (online !== undefined) {
      this.lastOnline = online;
    }
    const unset = isClockUnset(this.state);
    if (!unset) {
      this.resetUnsetTracking();
    }
    if (cameBack) {
      this.request('reconnected');
    } else if (unset && !this.inFlight && !this.pending && Date.now() >= this.unsetRecheckAt) {
      // The appliance can keep reporting UNSET after a sync; don't loop on it.
      if (this.unsetSyncs < MAX_UNSET_SYNCS) {
        this.request('clock not set');
      } else if (!this.unsetGaveUp) {
        this.unsetGaveUp = true;
        this.options.logger.warn(`[${this.name}] Clock still reported as not set after ${this.unsetSyncs} syncs;`
          + ' ignoring that report until it clears, the appliance reconnects or the clock is synced by hand');
      }
    }
  }

  private resetUnsetTracking(): void {
    this.unsetSyncs = 0;
    this.unsetRecheckAt = 0;
    this.unsetGaveUp = false;
  }

  /** Ask for a sync soon. A manual request or a reconnect starts afresh: no retry back-off. */
  request(reason: SyncReason): void {
    if (this.stopped) {
      return;
    }
    if (this.unsupported) {
      if (reason === 'manual') {
        this.options.logger.warn(`[${this.name}] Clock sync is not supported by this model`);
      }
      return;
    }
    this.pending = reason;
    if (reason === 'manual' || reason === 'reconnected') {
      this.retryAt = 0;
      this.resetUnsetTracking();
    }
    this.schedule(reason === 'manual' ? 0 : EVENT_DELAY_MS);
  }

  /** Check again in `ms`, and send nothing before then. */
  private schedule(ms: number): void {
    if (this.stopped) {
      return;
    }
    if (this.soonTimer) {
      clearTimeout(this.soonTimer);
    }
    this.settleUntil = Date.now() + ms;
    this.soonTimer = setTimeout(() => {
      this.soonTimer = null;
      void this.check();
    }, ms);
  }

  /** Run one scheduling check; sends the clock if it is due. Returns true when a sync was sent and accepted. */
  async check(): Promise<boolean> {
    if (this.stopped || this.unsupported || this.inFlight) {
      return false;
    }
    const reason = dueReason({ lastSyncAt: this.lastSyncAt, lastOffset: this.lastOffset, pending: this.pending }, this.now());
    if (!reason) {
      return false;
    }
    const nowMs = Date.now();
    if (nowMs < this.settleUntil || nowMs < this.retryAt) {
      return false;
    }
    if (this.mustWait(reason)) {
      return false;
    }
    return this.sync(reason);
  }

  /** True (and says why in the debug log) when the clock must not be sent now. */
  private mustWait(reason: SyncReason): boolean {
    // LG reports the appliance offline: a command would only fail.
    if (this.online === false) {
      // onSnapshot() asks for a sync as soon as the appliance is back online.
      if (!this.offlineLogged) {
        this.offlineLogged = true;
        this.options.logger.debug(`[${this.name}] Clock sync (${reason}) waiting: appliance is offline`);
      }
      return true;
    }
    this.offlineLogged = false;
    if (this.options.isBusy()) {
      this.options.logger.debug(`[${this.name}] Clock sync (${reason}) postponed: appliance is in use`);
      return true;
    }
    return false;
  }

  /** Wait for the next minute to start, unless it just did. stop() ends the wait early. */
  private async waitForMinuteStart(): Promise<void> {
    const before = this.now();
    const msIntoMinute = before.second * ONE_SECOND_MS + before.millisecond;
    if (msIntoMinute <= 2 * ONE_SECOND_MS) {
      return;
    }
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => this.cancelWait?.(), ONE_MINUTE_MS - msIntoMinute + 500);
      this.cancelWait = () => {
        clearTimeout(timer);
        this.cancelWait = null;
        resolve();
      };
    });
  }

  private async sync(reason: SyncReason): Promise<boolean> {
    const device = this.options.device();
    const command = resolveClockCommand(device.deviceModel, this.options.fields, this.options.stateKey);
    if (!command) {
      // Nothing can change that: say it once and stop checking.
      this.unsupported = true;
      this.pending = null;
      this.clearTimers();
      this.options.logger.warn(`[${this.name}] Clock sync is not supported by this model`);
      return false;
    }

    this.inFlight = true;
    try {
      // Without a seconds field the appliance starts the minute when the command lands:
      // send it right after the minute turns so the clock is not up to a minute behind.
      if (!command.hasSeconds) {
        await this.waitForMinuteStart();
        // Up to a minute went by: cooking may have started, or the appliance gone.
        if (this.stopped || this.mustWait(reason)) {
          return false;
        }
      }

      let time = this.now();
      let accepted: unknown = false;
      const sent = await (this.options.runCommand ?? runUngated)(async () => {
        time = this.now();
        const payload = buildClockPayload(command, this.state, time);
        this.options.logger.debug(`[${this.name}] Clock sync payload: ${JSON.stringify(payload)}`);
        accepted = await this.options.platform.ThinQ?.deviceControl(device.id, {
          dataKey: null,
          dataValue: null,
          dataSetList: { [command.stateKey]: payload },
          dataGetList: null,
        }, 'Set', CLOCK_SYNC_CTRL_KEY, 'control-sync', { quiet: true });
      });
      if (!sent) {
        this.options.logger.debug(`[${this.name}] Clock sync (${reason}) postponed: another command is being sent`);
        this.schedule(EVENT_DELAY_MS);
        return false;
      }
      if (!accepted) {
        throw new Error('command was not accepted by the appliance');
      }

      this.options.logger.info(`[${this.name}] Clock set to ${time.toFormat('h:mm a')} (${reason})`);
      this.lastSyncAt = time;
      this.lastOffset = time.offset;
      this.pending = null;
      this.failures = 0;
      this.retryAt = 0;
      if (reason === 'clock not set') {
        this.unsetSyncs++;
      }
      return true;
    } catch (error) {
      // Keep the reason so the next check retries it.
      this.pending = reason;
      if (this.online === false) {
        // Went offline mid-sync: no back-off, it syncs again when the appliance reconnects.
        this.options.logger.debug(`[${this.name}] Clock sync (${reason}) failed: appliance went offline`);
        return false;
      }
      this.failures++;
      const wait = retryDelayMs(this.failures);
      this.retryAt = Date.now() + wait;
      this.options.logger.warn(`[${this.name}] Clock sync (${reason}) failed: ${(error as Error)?.message || error}.`
        + ` Retrying in ${Math.round(wait / ONE_MINUTE_MS)} min.`);
      return false;
    } finally {
      this.inFlight = false;
      this.unsetRecheckAt = Date.now() + unsetRecheckMs(this.unsetSyncs);
    }
  }
}

async function runUngated(command: () => Promise<void>): Promise<boolean> {
  await command();
  return true;
}

export const CLOCK_SYNC_SWITCH_NAME = 'Sync Clock';
export const CLOCK_SYNC_SWITCH_SUBTYPE = 'clock-sync';

export interface AttachClockSyncOptions extends Omit<ClockSyncOptions, 'device' | 'now'> {
  accessory: PlatformAccessory<AccessoryContext>;
  enabled: boolean;
}

/**
 * Start clock sync for a cooking appliance and expose a momentary "Sync Clock"
 * switch. When disabled, removes a switch left over from an earlier run.
 */
export function attachClockSync(options: AttachClockSyncOptions): ClockSync | null {
  const { platform, accessory, enabled } = options;
  const existing = accessory.getServiceById(platform.Service.Switch, CLOCK_SYNC_SWITCH_SUBTYPE);
  if (!enabled) {
    if (existing) {
      accessory.removeService(existing);
    }
    return null;
  }

  const clockSync = new ClockSync({ ...options, device: () => accessory.context.device });
  const service = createSwitch(platform, accessory, CLOCK_SYNC_SWITCH_NAME, CLOCK_SYNC_SWITCH_SUBTYPE);
  service.getCharacteristic(platform.Characteristic.On)
    .onGet(() => false)
    .onSet((value: CharacteristicValue) => {
      if (normalizeBoolean(value)) {
        clockSync.request('manual');
        resetMomentarySwitch(platform, service);
      }
    });
  clockSync.start();
  return clockSync;
}
