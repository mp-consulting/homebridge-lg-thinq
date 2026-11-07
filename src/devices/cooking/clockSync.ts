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

export const STARTUP_DELAY_MS = ONE_MINUTE_MS;
export const CHECK_INTERVAL_MS = 5 * ONE_MINUTE_MS;
/** Wait after a reconnect / "clock unset" report before sending, so the appliance settles. */
export const EVENT_DELAY_MS = 30 * ONE_SECOND_MS;
/** The daily sync runs at the first check after this local hour. */
export const DAILY_SYNC_HOUR = 3;
/** After any sync attempt, ignore "clock not set" reports for this long. */
export const UNSET_RECHECK_MS = 10 * ONE_MINUTE_MS;
const RETRY_BASE_MS = 15 * ONE_MINUTE_MS;
const RETRY_MAX_MS = 6 * ONE_HOUR_MS;

export type SyncReason = 'startup' | 'reconnected' | 'clock not set' | 'time change' | 'daily' | 'manual';

export interface WallTime {
  hour: number;
  minute: number;
  second: number;
}

type ModelData = Record<string, unknown> | undefined;
type Dict = Record<string, unknown>;

function asDict(value: unknown): Dict | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Dict) : undefined;
}

/**
 * The SetPreference `ovenState` template from the model JSON, or null when the
 * model does not declare one.
 */
export function getPreferenceTemplate(model: ModelData): Dict | null {
  const control = asDict(model?.ControlWifi);
  const action = asDict(control?.action) ?? control;
  const pref = asDict(action?.[CLOCK_SYNC_CTRL_KEY]);
  return asDict(asDict(pref?.data)?.ovenState) ?? null;
}

/** Find a field's value spec in the model's `Value` table (keys there are usually capitalised). */
export function findValueSpec(model: ModelData, key: string): Dict | undefined {
  const values = asDict(model?.Value);
  if (!values) {
    return undefined;
  }
  const lower = key.toLowerCase();
  const match = Object.keys(values).find(k => k.toLowerCase() === lower);
  return match ? asDict(values[match]) : undefined;
}

/**
 * Convert a 0-23 hour to what the appliance accepts. Most take 0-23, but some
 * microwaves declare a 0-11 (or 1-12) range for the hour field.
 */
export function encodeHour(hour: number, spec: Dict | undefined): number {
  const max = Number(asDict(spec?.option)?.max);
  if (Number.isFinite(max) && max === 11) {
    return hour % 12;
  }
  if (Number.isFinite(max) && max === 12) {
    return hour % 12 || 12;
  }
  return hour;
}

/**
 * Build the SetPreference `ovenState` payload that sets the clock and leaves
 * every other setting as it is (its current reported value, else NOT_SET).
 * Returns null when the model cannot set the clock.
 */
export function buildClockPayload(
  model: ModelData,
  state: Dict | undefined,
  fields: ClockFields,
  time: WallTime,
): Dict | null {
  const template = getPreferenceTemplate(model);
  if (!template || !(fields.hour in template) || !(fields.minute in template)) {
    return null;
  }

  const payload: Dict = {};
  for (const key of Object.keys(template)) {
    if (key === 'cmdOptionContentsType' || key === 'cmdOptionDataLength') {
      payload[key] = REMOTE_SETTING;
    } else if (key === fields.hour) {
      payload[key] = encodeHour(time.hour, findValueSpec(model, key));
    } else if (key === fields.minute) {
      payload[key] = time.minute;
    } else if (fields.second && key === fields.second) {
      payload[key] = time.second;
    } else {
      const current = state?.[key];
      payload[key] = current === undefined || current === null || current === '' ? NOT_SET : current;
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

export interface ClockSyncOptions {
  platform: LGThinQHomebridgePlatform;
  logger: Logger;
  device: () => Device;
  fields: ClockFields;
  /** The snapshot key holding the appliance state (ovenState). */
  stateKey: string;
  /** True while cooking: the clock is not touched then. */
  isBusy: () => boolean;
  /** For tests. */
  now?: () => DateTime;
}

export class ClockSync {
  private lastSyncAt: DateTime | null = null;
  private lastOffset: number | null = null;
  private pending: SyncReason | null = null;
  private failures = 0;
  private retryAt = 0;
  private lastAttemptAt = 0;
  private inFlight = false;
  private lastOnline: boolean | undefined;
  private intervalTimer: ReturnType<typeof setInterval> | null = null;
  private soonTimer: ReturnType<typeof setTimeout> | null = null;
  private unsupportedLogged = false;
  private offlineLogged = false;

  constructor(private readonly options: ClockSyncOptions) {}

  private get name(): string {
    return this.options.device().name;
  }

  /** True when LG reports the appliance offline; commands would only fail then. */
  private isOffline(): boolean {
    const device = this.options.device();
    return (device.online ?? device.snapshot?.online) === false;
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
    this.stop();
    this.lastOnline = this.options.device().snapshot?.online;
    this.schedule(STARTUP_DELAY_MS);
    this.intervalTimer = setInterval(() => void this.check(), CHECK_INTERVAL_MS);
  }

  stop(): void {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    if (this.soonTimer) {
      clearTimeout(this.soonTimer);
      this.soonTimer = null;
    }
  }

  /** Call whenever a new snapshot has been merged into the device. */
  onSnapshot(): void {
    const online = this.options.device().snapshot?.online;
    const cameBack = online === true && this.lastOnline === false;
    if (online !== undefined) {
      this.lastOnline = online;
    }
    if (cameBack) {
      this.request('reconnected');
    } else if (isClockUnset(this.state) && !this.inFlight && !this.pending
      && Date.now() - this.lastAttemptAt > UNSET_RECHECK_MS) {
      // The appliance can keep reporting UNSET for a while after a sync; don't loop on it.
      this.request('clock not set');
    }
  }

  /** Ask for a sync soon. Manual requests skip the retry back-off. */
  request(reason: SyncReason): void {
    this.pending = reason;
    if (reason === 'manual') {
      this.retryAt = 0;
      this.schedule(0);
    } else {
      this.schedule(EVENT_DELAY_MS);
    }
  }

  private schedule(ms: number): void {
    if (this.soonTimer) {
      clearTimeout(this.soonTimer);
    }
    this.soonTimer = setTimeout(() => {
      this.soonTimer = null;
      void this.check();
    }, ms);
  }

  /** Run one scheduling check; sends the clock if it is due. Returns true when a sync was sent and accepted. */
  async check(): Promise<boolean> {
    if (this.inFlight) {
      return false;
    }
    const now = this.now();
    const reason = dueReason({ lastSyncAt: this.lastSyncAt, lastOffset: this.lastOffset, pending: this.pending }, now);
    if (!reason) {
      return false;
    }
    if (Date.now() < this.retryAt) {
      return false;
    }
    if (this.isOffline()) {
      // onSnapshot() asks for a sync as soon as the appliance is back online.
      if (!this.offlineLogged) {
        this.offlineLogged = true;
        this.options.logger.debug(`[${this.name}] Clock sync (${reason}) waiting: appliance is offline`);
      }
      return false;
    }
    this.offlineLogged = false;
    if (this.options.isBusy()) {
      this.options.logger.debug(`[${this.name}] Clock sync (${reason}) postponed: appliance is in use`);
      return false;
    }
    return this.sync(reason);
  }

  private async sync(reason: SyncReason): Promise<boolean> {
    const device = this.options.device();
    const model = device.deviceModel?.data as ModelData;
    const { fields } = this.options;
    const template = getPreferenceTemplate(model);
    const hasSeconds = !!fields.second && !!template && fields.second in template;

    if (!buildClockPayload(model, this.state, fields, { hour: 0, minute: 0, second: 0 })) {
      if (!this.unsupportedLogged) {
        this.unsupportedLogged = true;
        this.options.logger.warn(`[${this.name}] Clock sync is not supported by this model`);
      }
      this.pending = null;
      this.lastSyncAt = this.now();
      this.lastOffset = this.lastSyncAt.offset;
      return false;
    }

    this.inFlight = true;
    try {
      // Without a seconds field the appliance starts the minute when the command lands:
      // send it right after the minute turns so the clock is not up to a minute behind.
      if (!hasSeconds) {
        const before = this.now();
        const msIntoMinute = before.second * ONE_SECOND_MS + before.millisecond;
        if (msIntoMinute > 2 * ONE_SECOND_MS) {
          await new Promise(resolve => setTimeout(resolve, ONE_MINUTE_MS - msIntoMinute + 500));
        }
      }

      const time = this.now();
      const ovenState = buildClockPayload(model, this.state, fields, time);
      this.options.logger.debug(`[${this.name}] Clock sync payload: ${JSON.stringify(ovenState)}`);

      const accepted = await this.options.platform.ThinQ?.deviceControl(device.id, {
        dataKey: null,
        dataValue: null,
        dataSetList: { ovenState },
        dataGetList: null,
      }, 'Set', CLOCK_SYNC_CTRL_KEY, 'control-sync', { quiet: true });

      if (!accepted) {
        throw new Error('command was not accepted by the appliance');
      }

      this.options.logger.info(`[${this.name}] Clock set to ${time.toFormat('h:mm a')} (${reason})`);
      this.lastSyncAt = time;
      this.lastOffset = time.offset;
      this.pending = null;
      this.failures = 0;
      this.retryAt = 0;
      return true;
    } catch (error) {
      // Keep the reason so the next check retries it.
      this.pending = reason;
      if (this.isOffline()) {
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
      this.lastAttemptAt = Date.now();
    }
  }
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
