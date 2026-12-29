import { afterEach, describe, expect, it, vi } from 'vitest';
import issue31 from '../protocol/fixtures/issue31-wireless.json';
import { MK75_KEYS } from '../device/mk75Layout';
import { encodeAction, getKeyCode, setKeyCode } from '../protocol/keycodes';
import { parseProfile, patchProfile } from '../protocol/lighting';
import { MockMk75 } from '../protocol/mock';
import { Mk75 } from '../protocol/mk75';
import { WirelessLink } from '../protocol/wireless/link';
import { MockWirelessIO } from '../protocol/wireless/mockWireless';
import { Mk75Wireless } from '../protocol/wireless/mk75Wireless';
import {
  applyKeymapProfile,
  captureKeymapProfile,
  countRemappedKeys,
  keymapProfileStore,
  mergeMacrosForKeymap,
  validateKeymapProfile,
} from './keymapProfileStore';
import { macroStore } from './macroStore';
import type { DeviceSnapshot } from './useDevice';

const read = async (d: { readProfile(): Promise<Uint8Array>; readKeyMatrix(): Promise<Uint8Array>; readRgbTable(): Promise<Uint8Array> }): Promise<DeviceSnapshot> => ({
  profile: await d.readProfile(),
  matrix: await d.readKeyMatrix(),
  rgbTable: await d.readRgbTable(),
});

afterEach(() => {
  macroStore.replaceAll({ macros: [], assignments: {} });
  keymapProfileStore.replaceAll([]);
  vi.restoreAllMocks();
});

describe('keymap profiles', () => {
  it('switches key mappings on USB without touching lighting, palette, or per-key LEDs, and skips unchanged writes', async () => {
    const mock = new MockMk75(0);
    const dev = new Mk75(mock, { readDelayMs: 0, writeDelayMs: 0 });
    let snap = await read(dev);
    const aIdx = MK75_KEYS.find((k) => k.label === 'A')!.index;
    const bIdx = MK75_KEYS.find((k) => k.label === 'B')!.index;

    const work = captureKeymapProfile('Work', snap.matrix);
    expect(countRemappedKeys(snap.matrix)).toBe(0);

    // Build a second keymap profile with A->B and a different lighting state on the keyboard.
    const gamingMatrix = setKeyCode(snap.matrix, aIdx, encodeAction({ kind: 'key', usage: 0x05, mods: 0 }));
    const gaming = captureKeymapProfile('Gaming', gamingMatrix);
    expect(countRemappedKeys(gamingMatrix)).toBe(1);

    // Change lighting on the keyboard so we verify keymap switching keeps it untouched.
    const st = parseProfile(snap.profile);
    st.activeIndex = 3;
    const changedProfile = patchProfile(snap.profile, st);
    await dev.writeProfile(changedProfile);
    snap = await read(dev);
    const profileBefore = new Uint8Array(mock.profile);
    const paletteBefore = new Uint8Array(mock.rgbTable);

    const writeProfileSpy = vi.spyOn(dev, 'writeProfile');
    const writePaletteSpy = vi.spyOn(dev, 'writeRgbTable');
    const writeLedSpy = vi.spyOn(dev, 'writeLedMatrix');
    const readProfileSpy = vi.spyOn(dev, 'readProfile');
    const readPaletteSpy = vi.spyOn(dev, 'readRgbTable');

    const r1 = await applyKeymapProfile(dev, snap, gaming);
    expect(r1.wrote).toEqual(['key mapping']);
    expect(r1.skipped).toEqual([]);
    expect(getKeyCode(r1.snap.matrix, aIdx)).toBe(getKeyCode(snap.matrix, bIdx));
    expect(writeProfileSpy).not.toHaveBeenCalled();
    expect(writePaletteSpy).not.toHaveBeenCalled();
    expect(writeLedSpy).not.toHaveBeenCalled();
    expect(readProfileSpy).not.toHaveBeenCalled();
    expect(readPaletteSpy).not.toHaveBeenCalled();
    expect(mock.profile).toEqual(profileBefore);
    expect(mock.rgbTable).toEqual(paletteBefore);

    // Re-applying Gaming writes and reads back nothing.
    const writesBefore = mock.writes.length;
    const readMatrixSpy = vi.spyOn(dev, 'readKeyMatrix');
    const r2 = await applyKeymapProfile(dev, r1.snap, gaming);
    expect(r2.wrote).toEqual([]);
    expect(mock.writes.length).toBe(writesBefore);
    expect(readMatrixSpy).not.toHaveBeenCalled();

    // Switching back to Work restores A and still leaves lighting untouched.
    const r3 = await applyKeymapProfile(dev, r2.snap, work);
    expect(r3.wrote).toEqual(['key mapping']);
    expect(getKeyCode(r3.snap.matrix, aIdx)).toBe(getKeyCode(snap.matrix, aIdx));
    expect(mock.profile).toEqual(profileBefore);
  });

  it('preserves unrelated macros in the library and restores referenced macros when switching keymap profiles', async () => {
    const mock = new MockMk75(0);
    const dev = new Mk75(mock, { readDelayMs: 0, writeDelayMs: 0 });
    const snap = await read(dev);
    const aIdx = MK75_KEYS.find((k) => k.label === 'A')!.index;

    const m1 = { id: 'm1', name: 'WorkMacro', events: [{ usage: 0x04, down: true, delay: 10 }] };
    const m2 = { id: 'm2', name: 'UnrelatedMacro', events: [{ usage: 0x05, down: true, delay: 10 }] };
    macroStore.replaceAll({ macros: [m1], assignments: { [aIdx]: { macroId: 'm1', mode: 1 } } });
    const withMacro = captureKeymapProfile('WithMacro', snap.matrix);
    expect(withMacro.macros.macros.map((m) => m.id)).toEqual(['m1']);

    // User later deletes m1 from library and creates m2 (unrelated to WithMacro).
    macroStore.replaceAll({ macros: [m2], assignments: {} });
    const merged = mergeMacrosForKeymap(withMacro.macros, macroStore.get());
    expect(merged.macros.map((m) => m.id)).toEqual(['m2', 'm1']);

    const res = await applyKeymapProfile(dev, snap, withMacro);
    expect(res.wrote).toEqual(['macros', 'key mapping']);
    expect(macroStore.get().macros.map((m) => m.id)).toEqual(['m2', 'm1']);
    expect(macroStore.get().assignments).toEqual({ [aIdx]: { macroId: 'm1', mode: 1 } });
  });

  it('supports optional Fn layer switching on layout-B boards and skips it cleanly on classic USB', async () => {
    const io = new MockWirelessIO(0);
    const wl = new Mk75Wireless(new WirelessLink(io, 0x13, undefined, { pace: 0, livePace: 0, ackMs: 30, readMs: 30, gapMs: 10, retryMs: 0 }), '3632', undefined, 0);
    const snap = await read(wl);
    const ledBefore = new Uint8Array(io.led);
    const palBefore = new Uint8Array(io.palette);
    const fn0 = await wl.readFnLayer();
    const aIdx = MK75_KEYS.find((k) => k.label === 'A')!.index;
    const fnCustom = setKeyCode(fn0, aIdx, encodeAction({ kind: 'consumer', usage: 0xe2 }));

    const prof = captureKeymapProfile('FnMedia', snap.matrix, undefined, undefined, fnCustom);
    const res = await applyKeymapProfile(wl, snap, prof);
    expect(res.wrote).toEqual(['Fn layer']);
    expect(res.skipped).toEqual([]);
    expect(getKeyCode(await wl.readFnLayer(), aIdx)).toBe(encodeAction({ kind: 'consumer', usage: 0xe2 }));
    // LED block (lighting + side lights) and palette stay completely untouched.
    expect(io.led).toEqual(ledBefore);
    expect(io.palette).toEqual(palBefore);

    // Applying a profile with an Fn layer on classic USB skips Fn layer cleanly.
    const classicMock = new MockMk75(0);
    const classicDev = new Mk75(classicMock, { readDelayMs: 0, writeDelayMs: 0 });
    const classicSnap = await read(classicDev);
    const classicWithFn = captureKeymapProfile('ClassicFn', classicSnap.matrix, undefined, undefined, fnCustom);
    const rClassic = await applyKeymapProfile(classicDev, classicSnap, classicWithFn);
    expect(rClassic.skipped).toEqual(['Fn layer (not supported on this connection)']);
  });

  it('skips macros on a 0x15 combo receiver while still switching normal keys', async () => {
    const io = new MockWirelessIO(0);
    const dev = new Mk75Wireless(new WirelessLink(io, 0x15, undefined, { pace: 0, livePace: 0, ackMs: 30, readMs: 30, gapMs: 10, retryMs: 0 }), 'combo', undefined, 0);
    const snap = await read(dev);
    const aIdx = MK75_KEYS.find((k) => k.label === 'A')!.index;
    const bIdx = MK75_KEYS.find((k) => k.label === 'B')!.index;

    const m = { id: 'm1', name: 'M1', events: [{ usage: 0x04, down: true, delay: 10 }] };
    macroStore.replaceAll({ macros: [m], assignments: { [bIdx]: { macroId: 'm1', mode: 1 } } });
    const remapped = setKeyCode(snap.matrix, aIdx, encodeAction({ kind: 'key', usage: 0x06, mods: 0 }));
    const prof = captureKeymapProfile('ComboTest', remapped);

    const res = await applyKeymapProfile(dev, snap, prof);
    expect(res.wrote).toEqual(['key mapping']);
    expect(res.skipped).toEqual(['macros (not supported on this receiver type)']);
    expect(getKeyCode(res.snap.matrix, aIdx)).toBe(encodeAction({ kind: 'key', usage: 0x06, mods: 0 }));
  });

  it('rejects cross-family keymap profiles before any device writes or macroStore changes', async () => {
    const classicMock = new MockMk75(0);
    const classicDev = new Mk75(classicMock, { readDelayMs: 0, writeDelayMs: 0 });
    const classicSnap = await read(classicDev);

    const io = new MockWirelessIO(0);
    const wlDev = new Mk75Wireless(new WirelessLink(io, 0x13, undefined, { pace: 0, livePace: 0, ackMs: 30, readMs: 30, gapMs: 10, retryMs: 0 }), '3632', undefined, 0);
    const wlSnap = await read(wlDev);
    const beforeLayer = new Uint8Array(io.layers[0]);

    macroStore.replaceAll({ macros: [{ id: 'keep', name: 'Keep', events: [] }], assignments: {} });
    const savedMacros = structuredClone(macroStore.get());

    const layoutBProfile = {
      ...captureKeymapProfile('Layout B', classicSnap.matrix),
      keyMatrix: issue31.snapshot.keyMatrix,
    };
    await expect(applyKeymapProfile(classicDev, classicSnap, layoutBProfile)).rejects.toThrow(/slot 59/);
    expect(classicMock.writes).toEqual([]);
    expect(macroStore.get()).toEqual(savedMacros);

    const classicProfile = captureKeymapProfile('Classic', classicSnap.matrix);
    await expect(applyKeymapProfile(wlDev, wlSnap, classicProfile)).rejects.toThrow();
    expect(io.layers[0]).toEqual(beforeLayer);
    expect(macroStore.get()).toEqual(savedMacros);
  });

  it('validates imported keymap profiles and rejects malformed entries', () => {
    const mock = new MockMk75(0);
    const valid = captureKeymapProfile('Valid', mock.matrix);
    expect(validateKeymapProfile(valid).name).toBe('Valid');
    expect(() => validateKeymapProfile(null)).toThrow(/Not a keymap profile/);
    expect(() => validateKeymapProfile({ ...valid, name: '   ' })).toThrow(/no name/);
    expect(() => validateKeymapProfile({ ...valid, keyMatrix: '0011' })).toThrow(/bad key matrix/);
    expect(() => validateKeymapProfile({ ...valid, fnLayer: '0011' })).toThrow(/bad Fn layer/);
  });
});
