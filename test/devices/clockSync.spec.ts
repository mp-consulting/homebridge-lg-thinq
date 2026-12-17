import { vi } from 'vitest';
import { DateTime } from 'luxon';
import {
  ClockSync,
  MICROWAVE_CLOCK_FIELDS,
  OVEN_CLOCK_FIELDS,
  buildClockPayload,
  dueReason,
  encodeHour,
  findValueSpec,
  getPreferenceTemplate,
  isClockUnset,
  retryDelayMs,
} from '../../src/devices/cooking/clockSync.js';

const ZONE = 'America/New_York';
const at = (iso: string) => DateTime.fromISO(iso, { zone: ZONE });

const ovenModel = {
  ControlWifi: {
    SetPreference: {
      data: {
        ovenState: {
          cmdOptionContentsType: '',
          cmdOptionDataLength: '',
          settingOvenClockTimeHour: '',
          settingOvenClockTimeMinute: '',
          settingBeepVolume: '',
          settingLanguage: '',
        },
      },
    },
  },
};

const microwaveModel = {
  ControlWifi: {
    action: {
      SetPreference: {
        data: {
          ovenState: {
            mwoSettingClockSetTimeHour: '',
            mwoSettingClockSetTimeMin: '',
            mwoSettingClockSetTimeSec: '',
            mwoSettingSound: '',
          },
        },
      },
    },
  },
  Value: {
    MwoSettingClockSetTimeHour: { type: 'Range', option: { min: 0, max: 11 } },
  },
};

describe('clock sync helpers', () => {
  it('finds the SetPreference template with or without an action wrapper', () => {
    expect(getPreferenceTemplate(ovenModel)).toHaveProperty('settingOvenClockTimeHour');
    expect(getPreferenceTemplate(microwaveModel)).toHaveProperty('mwoSettingClockSetTimeHour');
    expect(getPreferenceTemplate({})).toBeNull();
    expect(getPreferenceTemplate(undefined)).toBeNull();
  });

  it('looks up value specs case-insensitively', () => {
    expect(findValueSpec(microwaveModel, 'mwoSettingClockSetTimeHour')).toEqual({ type: 'Range', option: { min: 0, max: 11 } });
    expect(findValueSpec(microwaveModel, 'missing')).toBeUndefined();
  });

  it.each([
    [0, undefined, 0], [15, undefined, 15],
    [0, { option: { max: 11 } }, 0], [15, { option: { max: 11 } }, 3],
    [0, { option: { max: 12 } }, 12], [12, { option: { max: 12 } }, 12], [13, { option: { max: 12 } }, 1],
  ])('encodes hour %s with spec %j as %s', (hour, spec, expected) => {
    expect(encodeHour(hour, spec)).toBe(expected);
  });

  it('builds an oven payload that keeps the other settings', () => {
    const payload = buildClockPayload(ovenModel, { settingBeepVolume: 'HIGH' }, OVEN_CLOCK_FIELDS, { hour: 14, minute: 5, second: 30 });
    expect(payload).toEqual({
      cmdOptionContentsType: 'REMOTE_SETTING',
      cmdOptionDataLength: 'REMOTE_SETTING',
      settingOvenClockTimeHour: 14,
      settingOvenClockTimeMinute: 5,
      settingBeepVolume: 'HIGH',
      settingLanguage: 'NOT_SET',
    });
  });

  it('builds a microwave payload with seconds and a 12-hour clock', () => {
    const payload = buildClockPayload(microwaveModel, { mwoSettingSound: 'LOW' }, MICROWAVE_CLOCK_FIELDS, { hour: 23, minute: 59, second: 7 });
    expect(payload).toEqual({
      mwoSettingClockSetTimeHour: 11,
      mwoSettingClockSetTimeMin: 59,
      mwoSettingClockSetTimeSec: 7,
      mwoSettingSound: 'LOW',
    });
  });

  it('returns null when the model cannot set the clock', () => {
    expect(buildClockPayload({}, {}, OVEN_CLOCK_FIELDS, { hour: 1, minute: 2, second: 3 })).toBeNull();
    expect(buildClockPayload(ovenModel, {}, MICROWAVE_CLOCK_FIELDS, { hour: 1, minute: 2, second: 3 })).toBeNull();
  });

  it('detects an unset clock', () => {
    expect(isClockUnset({ LWOClockSet: 'UNSET' })).toBe(true);
    expect(isClockUnset({ LWOClockSet: 'SET' })).toBe(false);
    expect(isClockUnset(undefined)).toBe(false);
  });

  describe('dueReason', () => {
    const synced = at('2026-11-06T12:00:00');

    it('syncs at startup and for pending requests', () => {
      expect(dueReason({ lastSyncAt: null, lastOffset: null, pending: null }, synced)).toBe('startup');
      expect(dueReason({ lastSyncAt: synced, lastOffset: synced.offset, pending: 'manual' }, synced)).toBe('manual');
    });

    it('does nothing later the same day', () => {
      expect(dueReason({ lastSyncAt: synced, lastOffset: synced.offset, pending: null }, at('2026-11-06T23:00:00'))).toBeNull();
    });

    it('waits for the daily sync hour on the next day', () => {
      const state = { lastSyncAt: synced, lastOffset: synced.offset, pending: null };
      expect(dueReason(state, at('2026-11-07T02:30:00'))).toBeNull();
      expect(dueReason(state, at('2026-11-07T03:05:00'))).toBe('daily');
    });

    it('syncs after a daylight-saving change', () => {
      const beforeDst = at('2026-11-01T00:30:00');
      expect(dueReason({ lastSyncAt: beforeDst, lastOffset: beforeDst.offset, pending: null }, at('2026-11-01T01:30:00').plus({ hours: 1 })))
        .toBe('time change');
    });
  });

  it('backs off retries up to a cap', () => {
    expect(retryDelayMs(1)).toBe(15 * 60_000);
    expect(retryDelayMs(2)).toBe(30 * 60_000);
    expect(retryDelayMs(10)).toBe(6 * 3_600_000);
  });
});

describe('ClockSync', () => {
  const makeSync = (opts: { accepted?: boolean; busy?: boolean } = {}) => {
    const deviceControl = vi.fn().mockResolvedValue(opts.accepted ?? true);
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const device = {
      id: 'dev-1',
      name: 'Microwave',
      data: { timezoneCode: ZONE },
      snapshot: { online: true, ovenState: { mwoSettingSound: 'HIGH' } },
      deviceModel: { data: microwaveModel },
    };
    const sync = new ClockSync({
      platform: { ThinQ: { deviceControl } } as any,
      logger: logger as any,
      device: () => device as any,
      fields: MICROWAVE_CLOCK_FIELDS,
      stateKey: 'ovenState',
      isBusy: () => !!opts.busy,
      now: () => at('2026-11-06T18:42:10'),
    });
    return { sync, deviceControl, logger, device };
  };

  it('sends the SetPreference command on the first check', async () => {
    const { sync, deviceControl } = makeSync();
    expect(await sync.check()).toBe(true);
    expect(deviceControl).toHaveBeenCalledWith('dev-1', {
      dataKey: null,
      dataValue: null,
      dataSetList: {
        ovenState: {
          mwoSettingClockSetTimeHour: 6,
          mwoSettingClockSetTimeMin: 42,
          mwoSettingClockSetTimeSec: 10,
          mwoSettingSound: 'HIGH',
        },
      },
      dataGetList: null,
    }, 'Set', 'SetPreference', 'control-sync', { quiet: true });
    // Nothing more to do until tomorrow.
    expect(await sync.check()).toBe(false);
  });

  it('does not touch the clock while the appliance is in use', async () => {
    const { sync, deviceControl } = makeSync({ busy: true });
    expect(await sync.check()).toBe(false);
    expect(deviceControl).not.toHaveBeenCalled();
  });

  it('backs off after a rejected command', async () => {
    const { sync, deviceControl, logger } = makeSync({ accepted: false });
    expect(await sync.check()).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Retrying in 15 min'));
    expect(await sync.check()).toBe(false);
    expect(deviceControl).toHaveBeenCalledTimes(1);
  });

  it('waits quietly while the appliance is offline, then syncs when it reconnects', async () => {
    vi.useFakeTimers();
    try {
      const { sync, deviceControl, logger, device } = makeSync();
      device.snapshot.online = false;
      sync.onSnapshot();
      expect(await sync.check()).toBe(false);
      expect(await sync.check()).toBe(false);
      expect(deviceControl).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
      expect(logger.debug).toHaveBeenCalledTimes(1);

      device.snapshot.online = true;
      sync.onSnapshot();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(deviceControl).toHaveBeenCalledTimes(1);
      expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('(reconnected)'));
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not back off when the appliance drops offline mid-sync', async () => {
    const { sync, deviceControl, logger, device } = makeSync();
    deviceControl.mockImplementationOnce(async () => {
      device.snapshot.online = false;
      return false;
    });
    expect(await sync.check()).toBe(false);
    expect(logger.warn).not.toHaveBeenCalled();

    device.snapshot.online = true;
    expect(await sync.check()).toBe(true);
    expect(deviceControl).toHaveBeenCalledTimes(2);
  });
});
