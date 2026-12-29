import { describe, expect, it } from 'vitest';
import hidSelectSrc from '../../desktop/hidSelect.cjs?raw';
import {
  createAppSwitchMachine,
  defaultAppRulesSettings,
  matchAppRule,
  normalizeProcessName,
  parseAppRules,
  pickBestHidDevice,
  scoreHidDevice,
  type AppRule,
  type AppRulesSettings,
  type HidCandidate,
} from './appRules';

const hidSelectMod = {
  exports: {} as {
    scoreHidDevice: typeof scoreHidDevice;
    pickBestHidDevice: typeof pickBestHidDevice;
  },
};
new Function('module', 'exports', hidSelectSrc)(hidSelectMod, hidSelectMod.exports);
const desktopHidSelect = hidSelectMod.exports;

describe('HID device scoring (wired > 2.4 GHz > Bluetooth)', () => {
  const wiredVendor: HidCandidate = { deviceId: 'usb-ff00', vendorId: 0x258a, productId: 0x010c, usagePage: 0xff00 };
  const wiredKbd: HidCandidate = { deviceId: 'usb-kbd', vendorId: 0x258a, productId: 0x010c, usagePage: 0x0001 };
  const receiverVendor: HidCandidate = { deviceId: 'rf-ff02', vendorId: 0x3554, productId: 0xfa09, usagePage: 0xff02 };
  const receiverOther: HidCandidate = { deviceId: 'rf-kbd', vendorId: 0x3554, productId: 0xfa09, usagePage: 0x0001 };
  const bluetoothVendor: HidCandidate = { deviceId: 'bt-ff02', vendorId: 0x3554, productId: 0xfa07, usagePage: 0xff02 };
  const unknown: HidCandidate = { deviceId: 'other', vendorId: 0x1234, productId: 0x5678, usagePage: 0x0001 };

  it('prefers wired 258A:010C (usagePage 0xFF00) > 2.4 GHz 3554:FA09 > Bluetooth 3554:FA07 in auto mode', () => {
    const shuffled = [unknown, bluetoothVendor, receiverOther, receiverVendor, wiredKbd, wiredVendor];
    expect(pickBestHidDevice(shuffled, 'auto')?.deviceId).toBe('usb-ff00');
    expect(pickBestHidDevice([bluetoothVendor, receiverVendor], 'auto')?.deviceId).toBe('rf-ff02');
    expect(pickBestHidDevice([unknown, bluetoothVendor], 'auto')?.deviceId).toBe('bt-ff02');
    expect(scoreHidDevice(wiredVendor)).toBeGreaterThan(scoreHidDevice(wiredKbd));
    expect(scoreHidDevice(wiredKbd)).toBeGreaterThan(scoreHidDevice(receiverVendor));
    expect(scoreHidDevice(receiverVendor)).toBeGreaterThan(scoreHidDevice(bluetoothVendor));
  });

  it('honours explicit preferred connection override and falls back cleanly if absent', () => {
    const all = [wiredVendor, receiverVendor, bluetoothVendor];
    expect(pickBestHidDevice(all, 'receiver')?.deviceId).toBe('rf-ff02');
    expect(pickBestHidDevice(all, 'bluetooth')?.deviceId).toBe('bt-ff02');
    expect(pickBestHidDevice(all, 'usb')?.deviceId).toBe('usb-ff00');
    // Preferred bluetooth not present -> falls back to auto ranking (usb).
    expect(pickBestHidDevice([receiverVendor, wiredVendor], 'bluetooth')?.deviceId).toBe('usb-ff00');
  });

  it('matches desktop/hidSelect.cjs scoring identically', () => {
    const list = [bluetoothVendor, receiverOther, receiverVendor, wiredKbd, wiredVendor];
    for (const pref of ['auto', 'usb', 'receiver', 'bluetooth'] as const) {
      expect(desktopHidSelect.pickBestHidDevice(list, pref)?.deviceId).toBe(pickBestHidDevice(list, pref)?.deviceId);
      for (const d of list) {
        expect(desktopHidSelect.scoreHidDevice(d, pref)).toBe(scoreHidDevice(d, pref));
      }
    }
  });
});

describe('per-app rule matching & parsing', () => {
  const rules: AppRule[] = [
    { id: 'r1', process: 'VALORANT-Win64-Shipping.exe', target: { kind: 'gameMode', setupId: 'shooter' }, restoreOnBlur: true, enabled: true },
    { id: 'r2', process: 'Code', target: { kind: 'profile', profileId: 'coding' }, restoreOnBlur: false, enabled: true },
    { id: 'r3', process: 'disabled.exe', target: { kind: 'profile', profileId: 'x' }, restoreOnBlur: true, enabled: false },
  ];

  it('matches process names case-insensitively with or without .exe or full paths', () => {
    expect(normalizeProcessName('C:\\Riot Games\\VALORANT-Win64-Shipping.exe')).toBe('valorant-win64-shipping');
    expect(matchAppRule(rules, 'valorant-win64-shipping.exe')?.id).toBe('r1');
    expect(matchAppRule(rules, 'VALORANT-WIN64-SHIPPING')?.id).toBe('r1');
    expect(matchAppRule(rules, 'code.exe')?.id).toBe('r2');
    expect(matchAppRule(rules, 'disabled.exe')).toBeNull();
    expect(matchAppRule(rules, 'notepad.exe')).toBeNull();
  });

  it('validates and rejects malformed serialized settings', () => {
    const valid: AppRulesSettings = { v: 1, enabled: true, dwellMs: 2000, rules };
    expect(parseAppRules(valid)).toEqual(valid);
    expect(parseAppRules(defaultAppRulesSettings())).toEqual(defaultAppRulesSettings());
    expect(parseAppRules({ v: 2, enabled: true, dwellMs: 2000, rules: [] })).toBeUndefined();
    expect(parseAppRules({ v: 1, enabled: 'yes', dwellMs: 2000, rules: [] })).toBeUndefined();
    expect(parseAppRules({ v: 1, enabled: true, dwellMs: 2000, rules: [{ id: 'a', process: ' ', target: { kind: 'profile', profileId: 'p' }, restoreOnBlur: true, enabled: true }] })).toBeUndefined();
    expect(parseAppRules({ v: 1, enabled: true, dwellMs: 2000, rules: [{ id: 'a', process: 'code.exe', target: { kind: 'invalid' }, restoreOnBlur: true, enabled: true }] })).toBeUndefined();
  });
});

describe('app switch dwell & restore state machine', () => {
  const shooterRule: AppRule = {
    id: 'r-val',
    process: 'valorant-win64-shipping.exe',
    target: { kind: 'gameMode', setupId: 'shooter' },
    restoreOnBlur: true,
    enabled: true,
  };
  const codeRule: AppRule = {
    id: 'r-code',
    process: 'code.exe',
    target: { kind: 'profile', profileId: 'coding' },
    restoreOnBlur: false,
    enabled: true,
  };
  const settings: AppRulesSettings = { v: 1, enabled: true, dwellMs: 2000, rules: [shooterRule, codeRule] };

  it('ignores brief focus / alt-tab shorter than dwellMs and triggers once dwell completes', () => {
    const m = createAppSwitchMachine();
    // Brief focus on Valorant (1.5 s), then back to desktop -> never switches.
    expect(m.observe({ process: 'valorant-win64-shipping.exe' }, settings, 0)).toBeNull();
    expect(m.pendingDelayMs(settings, 1000)).toBe(1000);
    expect(m.observe({ process: 'valorant-win64-shipping.exe' }, settings, 1500)).toBeNull();
    expect(m.observe({ process: 'explorer.exe' }, settings, 1600)).toBeNull();
    expect(m.activeRule()).toBeNull();

    // Sustained focus for 2.0 s -> applies rule once.
    expect(m.observe({ process: 'VALORANT-Win64-Shipping.exe' }, settings, 3000)).toBeNull();
    expect(m.observe({ process: 'VALORANT-Win64-Shipping.exe' }, settings, 4999)).toBeNull();
    expect(m.observe({ process: 'VALORANT-Win64-Shipping.exe' }, settings, 5000)).toEqual({
      type: 'apply',
      rule: shooterRule,
      previousRule: null,
    });
    expect(m.activeRule()?.id).toBe('r-val');
    // Subsequent ticks in same app are no-ops.
    expect(m.observe({ process: 'valorant-win64-shipping.exe' }, settings, 9000)).toBeNull();
  });

  it('ignores brief alt-tab away from a mapped app and restores after dwell on exit', () => {
    const m = createAppSwitchMachine();
    m.observe({ process: 'valorant-win64-shipping.exe' }, settings, 0);
    expect(m.observe({ process: 'valorant-win64-shipping.exe' }, settings, 2000)?.type).toBe('apply');

    // Brief alt-tab to Discord for 1.2 s and back -> does NOT restore.
    expect(m.observe({ process: 'discord.exe' }, settings, 3000)).toBeNull();
    expect(m.observe({ process: 'discord.exe' }, settings, 4200)).toBeNull();
    expect(m.observe({ process: 'valorant-win64-shipping.exe' }, settings, 4300)).toBeNull();
    expect(m.activeRule()?.id).toBe('r-val');

    // Closing / switching away for >= 2 s -> restores previous state.
    expect(m.observe({ process: 'explorer.exe' }, settings, 6000)).toBeNull();
    expect(m.observe({ process: 'explorer.exe' }, settings, 8000)).toEqual({
      type: 'restore',
      fromRule: shooterRule,
    });
    expect(m.activeRule()).toBeNull();
  });

  it('keeps state on blur when restoreOnBlur is false, and switches cleanly to another mapped app', () => {
    const m = createAppSwitchMachine();
    m.observe({ process: 'code.exe' }, settings, 0);
    expect(m.observe({ process: 'code.exe' }, settings, 2000)).toEqual({
      type: 'apply',
      rule: codeRule,
      previousRule: null,
    });
    // Blur to explorer -> stays active (no restore).
    expect(m.observe({ process: 'explorer.exe' }, settings, 3000)).toBeNull();
    expect(m.observe({ process: 'explorer.exe' }, settings, 9000)).toBeNull();
    expect(m.activeRule()?.id).toBe('r-code');

    // Dwell on Valorant -> switches to Valorant rule.
    expect(m.observe({ process: 'valorant-win64-shipping.exe' }, settings, 10_000)).toBeNull();
    expect(m.observe({ process: 'valorant-win64-shipping.exe' }, settings, 12_000)).toEqual({
      type: 'apply',
      rule: shooterRule,
      previousRule: codeRule,
    });
  });

  it('respects manual override while staying in the same app and resumes on a different mapped app', () => {
    const m = createAppSwitchMachine();
    m.observe({ process: 'valorant-win64-shipping.exe' }, settings, 0);
    expect(m.observe({ process: 'valorant-win64-shipping.exe' }, settings, 2000)?.type).toBe('apply');

    // User manually turns Game mode off while Valorant is focused -> do not fight the user.
    m.notifyManualOverride();
    expect(m.activeRule()).toBeNull();
    expect(m.observe({ process: 'valorant-win64-shipping.exe' }, settings, 3000)).toBeNull();
    expect(m.observe({ process: 'valorant-win64-shipping.exe' }, settings, 9000)).toBeNull();

    // Switching to another mapped app (VS Code) and dwelling resumes automatic switching.
    expect(m.observe({ process: 'code.exe' }, settings, 10_000)).toBeNull();
    expect(m.observe({ process: 'code.exe' }, settings, 12_000)?.type).toBe('apply');
    expect(m.activeRule()?.id).toBe('r-code');
  });
});
