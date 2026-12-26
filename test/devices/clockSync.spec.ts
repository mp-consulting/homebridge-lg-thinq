import { vi } from 'vitest';
import { DateTime } from 'luxon';
import {
  ClockSync,
  MAX_UNSET_SYNCS,
  MICROWAVE_CLOCK_FIELDS,
  OVEN_CLOCK_FIELDS,
  buildClockPayload,
  dueReason,
  encodeHour,
  getPreferenceTemplate,
  isClockUnset,
  resolveClockCommand,
  retryDelayMs,
  unsetRecheckMs,
} from '../../src/devices/cooking/clockSync.js';
import { CommandGate } from '../../src/devices/cooking/controls.js';
import { DeviceModel } from '../../src/models/DeviceModel.js';

const ZONE = 'America/New_York';
const at = (iso: string) => DateTime.fromISO(iso, { zone: ZONE });
const model = (data: Record<string, unknown>) => new DeviceModel(data as any);
const TIME = { hour: 14, minute: 5, second: 30 };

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

/** A model that declares the command as a `dataForm` with fixed values and `{{placeholders}}`. */
const dataFormModel = {
  ControlWifi: {
    SetPreference: {
      command: 'Set',
      dataForm: {
        ovenState: {
          cmdOptionContentsType: 'REMOTE_PREFERENCE',
          cmdOptionDataLength: 4,
          settingOvenClockTimeHour: '{{ClockHour}}',
          settingOvenClockTimeMinute: '{{ClockMinute}}',
          settingClockDisplay: 'ENABLE',
          settingBeepVolume: '{{BeepVolume}}',
          settingLanguage: '{{Language}}',
        },
      },
    },
  },
  Value: {
    ClockHour: { data_type: 'range', value_validation: { min: 1, max: 12 } },
  },
};

describe('clock sync helpers', () => {
  it('finds the SetPreference template with or without an action wrapper', () => {
    expect(getPreferenceTemplate(ovenModel)).toHaveProperty('settingOvenClockTimeHour');
    expect(getPreferenceTemplate(microwaveModel)).toHaveProperty('mwoSettingClockSetTimeHour');
    expect(getPreferenceTemplate({})).toBeNull();
    expect(getPreferenceTemplate(undefined)).toBeNull();
  });

  it('finds a SetPreference template declared as a dataForm', () => {
    expect(getPreferenceTemplate(dataFormModel)).toHaveProperty('settingOvenClockTimeHour');
    expect(resolveClockCommand(model(dataFormModel), OVEN_CLOCK_FIELDS)).not.toBeNull();
  });

  it.each([
    [0, undefined, 0], [15, undefined, 15], [15, 23, 15],
    [0, 11, 0], [15, 11, 3],
    [0, 12, 12], [12, 12, 12], [13, 12, 1],
  ])('encodes hour %s with a maximum of %s as %s', (hour, max, expected) => {
    expect(encodeHour(hour, max)).toBe(expected);
  });

  it.each([
    ['option', { MwoSettingClockSetTimeHour: { type: 'Range', option: { min: 0, max: 11 } } }, 11],
    ['value_validation', { MwoSettingClockSetTimeHour: { data_type: 'range', value_validation: { min: 1, max: 12 } } }, 12],
    ['the exact field name', { mwoSettingClockSetTimeHour: { type: 'Range', option: { min: 0, max: 11 } } }, 11],
    ['an unknown value type', { MwoSettingClockSetTimeHour: { type: 'Mystery' } }, undefined],
    ['no entry', {}, undefined],
  ])('reads the hour range from %s', (_name, Value, expected) => {
    expect(resolveClockCommand(model({ ...microwaveModel, Value }), MICROWAVE_CLOCK_FIELDS)?.hourMax).toBe(expected);
  });

  it('sends a 12-hour clock to a model that declares the range as value_validation', () => {
    const Value = { MwoSettingClockSetTimeHour: { data_type: 'range', value_validation: { min: 1, max: 12 } } };
    const command = resolveClockCommand(model({ ...microwaveModel, Value }), MICROWAVE_CLOCK_FIELDS)!;
    expect(buildClockPayload(command, {}, { hour: 15, minute: 0, second: 0 }).mwoSettingClockSetTimeHour).toBe(3);
  });

  it('builds an oven payload that keeps the other settings', () => {
    const command = resolveClockCommand(model(ovenModel), OVEN_CLOCK_FIELDS)!;
    expect(command.hasSeconds).toBe(false);
    expect(buildClockPayload(command, { settingBeepVolume: 'HIGH' }, TIME)).toEqual({
      cmdOptionContentsType: 'REMOTE_SETTING',
      cmdOptionDataLength: 'REMOTE_SETTING',
      settingOvenClockTimeHour: 14,
      settingOvenClockTimeMinute: 5,
      settingBeepVolume: 'HIGH',
      settingLanguage: 'NOT_SET',
    });
  });

  it('builds a microwave payload with seconds and a 12-hour clock', () => {
    const command = resolveClockCommand(model(microwaveModel), MICROWAVE_CLOCK_FIELDS)!;
    expect(command.hasSeconds).toBe(true);
    expect(buildClockPayload(command, { mwoSettingSound: 'LOW' }, { hour: 23, minute: 59, second: 7 })).toEqual({
      mwoSettingClockSetTimeHour: 11,
      mwoSettingClockSetTimeMin: 59,
      mwoSettingClockSetTimeSec: 7,
      mwoSettingSound: 'LOW',
    });
  });

  it('keeps what the template fixes and fills only its placeholders', () => {
    const command = resolveClockCommand(model(dataFormModel), OVEN_CLOCK_FIELDS)!;
    const state = { settingClockDisplay: 'DISABLE', settingBeepVolume: 'HIGH', cmdOptionContentsType: 'OTHER' };
    expect(buildClockPayload(command, state, TIME)).toEqual({
      cmdOptionContentsType: 'REMOTE_PREFERENCE',
      cmdOptionDataLength: 4,
      settingOvenClockTimeHour: 2,
      settingOvenClockTimeMinute: 5,
      settingClockDisplay: 'ENABLE',
      settingBeepVolume: 'HIGH',
      settingLanguage: 'NOT_SET',
    });
  });

  it('returns null when the model cannot set the clock', () => {
    expect(resolveClockCommand(model({}), OVEN_CLOCK_FIELDS)).toBeNull();
    expect(resolveClockCommand(model(ovenModel), MICROWAVE_CLOCK_FIELDS)).toBeNull();
    expect(resolveClockCommand(undefined, OVEN_CLOCK_FIELDS)).toBeNull();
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
    expect(unsetRecheckMs(0)).toBe(10 * 60_000);
    expect(unsetRecheckMs(2)).toBe(40 * 60_000);
    expect(unsetRecheckMs(20)).toBe(6 * 3_600_000);
  });
});

describe('ClockSync', () => {
  interface SyncSetup {
    accepted?: boolean;
    busy?: boolean;
    modelData?: Record<string, unknown>;
    oven?: boolean;
    /** Follow the (fake) system clock instead of a fixed time. */
    liveClock?: boolean;
    runCommand?: (command: () => Promise<void>) => Promise<boolean>;
  }

  const makeSync = (opts: SyncSetup = {}) => {
    const deviceControl = vi.fn().mockResolvedValue(opts.accepted ?? true);
    const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
    const device = {
      id: 'dev-1',
      name: opts.oven ? 'Range' : 'Microwave',
      data: { timezoneCode: ZONE } as Record<string, unknown>,
      snapshot: { online: true as boolean | undefined, ovenState: { mwoSettingSound: 'HIGH' } as Record<string, unknown> },
      deviceModel: model(opts.modelData ?? (opts.oven ? ovenModel : microwaveModel)),
    };
    const usage = { busy: !!opts.busy };
    const sync = new ClockSync({
      platform: { ThinQ: { deviceControl } } as any,
      logger: logger as any,
      device: () => device as any,
      fields: opts.oven ? OVEN_CLOCK_FIELDS : MICROWAVE_CLOCK_FIELDS,
      stateKey: 'ovenState',
      isBusy: () => usage.busy,
      runCommand: opts.runCommand,
      now: opts.liveClock ? undefined : () => at('2026-11-06T18:42:10'),
    });
    return { sync, deviceControl, logger, device, usage };
  };

  /** Run with fake timers starting at a wall-clock time in ZONE, and no timer left behind. */
  const withFakeTime = async (iso: string, body: () => Promise<void>) => {
    vi.useFakeTimers();
    vi.setSystemTime(at(iso).toJSDate());
    try {
      await body();
    } finally {
      vi.useRealTimers();
    }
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

  describe('online state', () => {
    it('trusts the live snapshot over a stale offline flag from discovery', async () => {
      const { sync, deviceControl, device } = makeSync();
      device.data.online = false;
      expect(await sync.check()).toBe(true);
      expect(deviceControl).toHaveBeenCalledTimes(1);
    });

    it('trusts the live snapshot over a stale online flag from discovery', async () => {
      const { sync, deviceControl, device } = makeSync();
      device.data.online = true;
      device.snapshot.online = false;
      expect(await sync.check()).toBe(false);
      expect(deviceControl).not.toHaveBeenCalled();
    });

    it('falls back to the discovery flag when the snapshot does not say', async () => {
      const { sync, deviceControl, device } = makeSync();
      device.snapshot.online = undefined;
      device.data.online = false;
      expect(await sync.check()).toBe(false);
      expect(deviceControl).not.toHaveBeenCalled();
    });
  });

  describe('stop', () => {
    it('leaves no timer behind and ignores later requests', () => withFakeTime('2026-11-06T18:42:10', async () => {
      const { sync, deviceControl } = makeSync();
      sync.start();
      sync.stop();
      expect(vi.getTimerCount()).toBe(0);
      sync.request('manual');
      sync.onSnapshot();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(await sync.check()).toBe(false);
      expect(deviceControl).not.toHaveBeenCalled();
    }));

    it('sends nothing when stopped while waiting for the minute to turn', () => withFakeTime('2026-11-06T18:42:10', async () => {
      const { sync, deviceControl } = makeSync({ oven: true, liveClock: true });
      const result = sync.check();
      await vi.advanceTimersByTimeAsync(5_000);
      sync.stop();
      expect(await result).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(deviceControl).not.toHaveBeenCalled();
    }));
  });

  describe('waiting for the minute to turn', () => {
    it('sends just after the minute turns', () => withFakeTime('2026-11-06T18:42:10', async () => {
      const { sync, deviceControl } = makeSync({ oven: true, liveClock: true });
      const result = sync.check();
      await vi.advanceTimersByTimeAsync(49_000);
      expect(deviceControl).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await result).toBe(true);
      expect(deviceControl.mock.calls[0][1].dataSetList.ovenState).toMatchObject({
        settingOvenClockTimeHour: 18,
        settingOvenClockTimeMinute: 43,
      });
    }));

    it('does not send when cooking starts during the wait', () => withFakeTime('2026-11-06T18:42:10', async () => {
      const { sync, deviceControl, logger, usage } = makeSync({ oven: true, liveClock: true });
      const result = sync.check();
      await vi.advanceTimersByTimeAsync(20_000);
      usage.busy = true;
      await vi.advanceTimersByTimeAsync(40_000);
      expect(await result).toBe(false);
      expect(deviceControl).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();

      // Cooking over: the next check sends it, with no back-off in between.
      usage.busy = false;
      const retry = sync.check();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await retry).toBe(true);
    }));

    it('does not send when the appliance goes offline during the wait', () => withFakeTime('2026-11-06T18:42:10', async () => {
      const { sync, deviceControl, device } = makeSync({ oven: true, liveClock: true });
      const result = sync.check();
      await vi.advanceTimersByTimeAsync(20_000);
      device.snapshot.online = false;
      await vi.advanceTimersByTimeAsync(40_000);
      expect(await result).toBe(false);
      expect(deviceControl).not.toHaveBeenCalled();
    }));
  });

  describe('command gate', () => {
    it('sends through the gate it is given', async () => {
      const runCommand = vi.fn(async (command: () => Promise<void>) => {
        await command();
        return true;
      });
      const { sync, deviceControl } = makeSync({ runCommand });
      expect(await sync.check()).toBe(true);
      expect(runCommand).toHaveBeenCalledTimes(1);
      expect(deviceControl).toHaveBeenCalledTimes(1);
    });

    it('waits its turn while another command is in flight', () => withFakeTime('2026-11-06T18:42:10', async () => {
      const gate = new CommandGate(1000);
      const { sync, deviceControl, logger } = makeSync({ runCommand: command => gate.run(command) });
      let finish = () => {};
      void gate.run(() => new Promise<void>(resolve => {
        finish = resolve;
      }));

      expect(await sync.check()).toBe(false);
      expect(deviceControl).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();

      finish();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(deviceControl).toHaveBeenCalledTimes(1);
      gate.dispose();
    }));
  });

  describe('back-off', () => {
    it('starts afresh when the appliance reconnects', () => withFakeTime('2026-11-06T18:42:10', async () => {
      const { sync, deviceControl, device } = makeSync({ accepted: false });
      expect(await sync.check()).toBe(false);
      deviceControl.mockResolvedValue(true);

      device.snapshot.online = false;
      sync.onSnapshot();
      device.snapshot.online = true;
      sync.onSnapshot();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(deviceControl).toHaveBeenCalledTimes(2);
    }));

    it('starts afresh on a manual request', () => withFakeTime('2026-11-06T18:42:10', async () => {
      const { sync, deviceControl } = makeSync({ accepted: false });
      expect(await sync.check()).toBe(false);
      deviceControl.mockResolvedValue(true);
      sync.request('manual');
      await vi.advanceTimersByTimeAsync(0);
      expect(deviceControl).toHaveBeenCalledTimes(2);
    }));

    it('still holds for a "clock not set" report', () => withFakeTime('2026-11-06T18:42:10', async () => {
      const { sync, deviceControl, device } = makeSync({ accepted: false });
      expect(await sync.check()).toBe(false);
      device.snapshot.ovenState.LWOClockSet = 'UNSET';
      await vi.advanceTimersByTimeAsync(11 * 60_000);
      sync.onSnapshot();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(deviceControl).toHaveBeenCalledTimes(1);
    }));
  });

  describe('a clock that keeps reporting "not set"', () => {
    /** A day of status updates, one a minute. */
    const aDayOfSnapshots = async (sync: ClockSync) => {
      for (let minute = 0; minute < 24 * 60; minute++) {
        sync.onSnapshot();
        await vi.advanceTimersByTimeAsync(60_000);
      }
    };

    it('gives up after a few syncs, with one warning', () => withFakeTime('2026-11-06T18:42:10', async () => {
      const { sync, deviceControl, logger, device } = makeSync();
      device.snapshot.ovenState.LWOClockSet = 'UNSET';
      expect(await sync.check()).toBe(true);

      await aDayOfSnapshots(sync);
      expect(deviceControl).toHaveBeenCalledTimes(1 + MAX_UNSET_SYNCS);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('still reported as not set'));
      expect(vi.getTimerCount()).toBe(0);
    }));

    it('spaces those syncs further and further apart', () => withFakeTime('2026-11-06T18:42:10', async () => {
      const { sync, deviceControl, device } = makeSync();
      device.snapshot.ovenState.LWOClockSet = 'UNSET';
      expect(await sync.check()).toBe(true);
      const sentAt: number[] = [];
      deviceControl.mockImplementation(async () => {
        sentAt.push(Date.now());
        return true;
      });

      await aDayOfSnapshots(sync);
      const gaps = sentAt.slice(1).map((time, index) => Math.round((time - sentAt[index]) / 60_000));
      expect(gaps).toEqual([21, 41, 81]);
    }));

    it('reacts again once the appliance has reported the clock set', () => withFakeTime('2026-11-06T18:42:10', async () => {
      const { sync, deviceControl, device } = makeSync();
      device.snapshot.ovenState.LWOClockSet = 'UNSET';
      expect(await sync.check()).toBe(true);
      await aDayOfSnapshots(sync);
      deviceControl.mockClear();

      device.snapshot.ovenState.LWOClockSet = 'SET';
      sync.onSnapshot();
      // A power cut the plugin did not see: the clock is lost again.
      device.snapshot.ovenState.LWOClockSet = 'UNSET';
      sync.onSnapshot();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(deviceControl).toHaveBeenCalledTimes(1);
    }));
  });

  describe('a model that cannot set the clock', () => {
    it('says so once and stops checking', () => withFakeTime('2026-11-06T18:42:10', async () => {
      const { sync, deviceControl, logger, device } = makeSync({ modelData: {} });
      device.snapshot.ovenState.LWOClockSet = 'UNSET';
      sync.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('not supported'));
      expect(vi.getTimerCount()).toBe(0);

      for (let minute = 0; minute < 60; minute++) {
        sync.onSnapshot();
        await vi.advanceTimersByTimeAsync(60_000);
      }
      expect(vi.getTimerCount()).toBe(0);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(deviceControl).not.toHaveBeenCalled();
    }));

    it('answers a manual request with a warning', async () => {
      const { sync, deviceControl, logger } = makeSync({ modelData: {} });
      expect(await sync.check()).toBe(false);
      sync.request('manual');
      expect(logger.warn).toHaveBeenCalledTimes(2);
      expect(deviceControl).not.toHaveBeenCalled();
    });
  });

  describe('settle delay', () => {
    it('is not cut short by the periodic check', () => withFakeTime('2026-11-06T18:42:00', async () => {
      const { sync, deviceControl, device } = makeSync({ liveClock: true });
      sync.start();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(deviceControl).toHaveBeenCalledTimes(1);

      // Back online 10 s before the periodic check at 5:00.
      await vi.advanceTimersByTimeAsync(3 * 60_000 + 40_000);
      device.snapshot.online = false;
      sync.onSnapshot();
      await vi.advanceTimersByTimeAsync(10_000);
      device.snapshot.online = true;
      sync.onSnapshot();

      await vi.advanceTimersByTimeAsync(29_000);
      expect(deviceControl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(deviceControl).toHaveBeenCalledTimes(2);
      sync.stop();
    }));

    it('holds back a check made by hand as well', () => withFakeTime('2026-11-06T18:42:10', async () => {
      const { sync, deviceControl } = makeSync();
      sync.request('clock not set');
      expect(await sync.check()).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(deviceControl).toHaveBeenCalledTimes(1);
    }));
  });
});
