import { describe, expect, it } from 'vitest';
import {
  insertEvents,
  moveEvent,
  parseImportedMacros,
  RepeatMode,
  scaleDelays,
  setAllDelays,
  unmatchedEventIndices,
  type MacroEvent,
} from './macro';
import { Mk75 } from './mk75';
import { MockMk75 } from './mock';
import { macroStore } from '../ui/macroStore';
import { saveKeysAndMacros } from '../ui/saveKeys';
import type { DeviceApi, DeviceSnapshot } from '../ui/useDevice';

describe('macro editor helpers & draft keymap assignments (feature 05)', () => {
  const sample: MacroEvent[] = [
    { usage: 4, down: true, delay: 10 },
    { usage: 4, down: false, delay: 20 },
    { usage: 5, down: true, delay: 5 },
    { usage: 5, down: false, delay: 3 },
  ];

  it('inserts and reorders events safely', () => {
    expect(moveEvent(sample, 0, 2).map((e) => e.usage)).toEqual([4, 5, 4, 5]);
    expect(moveEvent(sample, -1, 2)).toEqual(sample);
    const inserted = insertEvents(sample, 2, [{ usage: 6, down: true, delay: 15 }]);
    expect(inserted).toHaveLength(5);
    expect(inserted[2].usage).toBe(6);
  });

  it('sets and scales delays while enforcing the 3 ms firmware minimum', () => {
    expect(setAllDelays(sample, 1).every((e) => e.delay === 3)).toBe(true);
    expect(setAllDelays(sample, 50).every((e) => e.delay === 50)).toBe(true);
    expect(scaleDelays(sample, 0.5).map((e) => e.delay)).toEqual([5, 10, 3, 3]);
    expect(scaleDelays(sample, 2).map((e) => e.delay)).toEqual([20, 40, 10, 6]);
  });

  it('detects unmatched down/up events', () => {
    expect(unmatchedEventIndices(sample).size).toBe(0);
    const unbalanced: MacroEvent[] = [
      { usage: 4, down: true, delay: 10 },
      { usage: 5, down: false, delay: 10 },
    ];
    expect([...unmatchedEventIndices(unbalanced)].sort()).toEqual([0, 1]);
  });

  it('parses single and library macro JSON and rejects malformed payloads', () => {
    const single = parseImportedMacros(JSON.stringify({ name: '  Hi ', events: [{ usage: 4, down: true, delay: 1 }] }));
    expect(single).toHaveLength(1);
    expect(single[0].name).toBe('Hi');
    expect(single[0].events[0].delay).toBe(3);

    const lib = parseImportedMacros(JSON.stringify({ format: 'mk75-macros', macros: [{ name: 'A', events: [] }] }));
    expect(lib[0].name).toBe('A');

    expect(() => parseImportedMacros('{"foo":1}')).toThrow(/Not a valid/);
    expect(() => parseImportedMacros(JSON.stringify({ name: 'Bad', events: [{ usage: 0xff, down: true, delay: 10 }] }))).toThrow(/invalid/);
  });

  it('saveKeysAndMacros commits draft assignments to macroStore only on success', async () => {
    macroStore.replaceAll({
      macros: [{ id: 'm1', name: 'Test', events: [{ usage: 4, down: true, delay: 10 }] }],
      assignments: {},
    });
    const dev = new Mk75(new MockMk75(0), { readDelayMs: 0, writeDelayMs: 0 });
    let snap: DeviceSnapshot = { profile: await dev.readProfile(), matrix: await dev.readKeyMatrix(), rgbTable: await dev.readRgbTable() };
    const api = {
      dev,
      snap,
      setSnap: (s: DeviceSnapshot | null) => {
        if (s) snap = s;
      },
      push: () => undefined,
    } as unknown as DeviceApi;

    // Draft assignments aren't in macroStore before save.
    const draft = { 9: { macroId: 'm1', mode: RepeatMode.Once } };
    expect(macroStore.get().assignments).toEqual({});

    await saveKeysAndMacros(api, snap.matrix, draft);
    expect(macroStore.get().assignments).toEqual(draft);
    macroStore.replaceAll({ macros: [], assignments: {} });
  });
});
