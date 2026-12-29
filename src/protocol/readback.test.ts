import { describe, expect, it } from 'vitest';
import { MK75_KEYS } from '../device/mk75Layout';
import { G5_FRAME_LEN, Mk75G5Wired } from './g5Wired';
import { buildLedMatrix, parseLedMatrix, type RGB } from './lighting';
import { decodeMacroStore, encodeMacroStore, macroStoreSpan, MOUSE_USAGE, planMacros, RepeatMode, STORE_BLOCK, type Macro } from './macro';
import type { FeatureTransport } from './transport';
import { WirelessLink } from './wireless/link';
import { Mk75Wireless } from './wireless/mk75Wireless';
import { MockWirelessIO } from './wireless/mockWireless';

const fastWireless = { pace: 0, livePace: 0, ackMs: 30, readMs: 30, gapMs: 10, retryMs: 0 };

describe('Layout B readback decoders (feature 04)', () => {
  it('parseLedMatrix(buildLedMatrix(map)) round-trips all 82 MK75 keys', () => {
    const map = new Map<number, RGB>();
    for (const k of MK75_KEYS) {
      map.set(k.index, [(k.index * 3 + 1) & 0xff, (k.index * 5 + 7) & 0xff, (k.index * 11 + 13) & 0xff]);
    }
    const buf = buildLedMatrix(map);
    const parsed = parseLedMatrix(buf);
    expect(Object.keys(parsed)).toHaveLength(MK75_KEYS.length);
    for (const k of MK75_KEYS) {
      expect(parsed[k.index]).toEqual(map.get(k.index));
    }
  });

  it('decodeMacroStore(encodeMacroStore(macros)) round-trips names, keys, modifiers, mouse buttons, and long delays', () => {
    const input: Macro[] = [
      {
        id: 'm1',
        name: 'CopyPaste',
        events: [
          { usage: 0xe0, down: true, delay: 12 }, // LCtrl
          { usage: 0x06, down: true, delay: 25 }, // C
          { usage: 0x06, down: false, delay: 10 },
          { usage: 0xe0, down: false, delay: 120_000 }, // > 65,535 ms (20-bit delay)
        ],
      },
      {
        id: 'm2',
        name: 'Clicks',
        events: [
          { usage: MOUSE_USAGE.left, down: true, delay: 15 },
          { usage: MOUSE_USAGE.left, down: false, delay: 20 },
          { usage: MOUSE_USAGE.middle, down: true, delay: 15 },
          { usage: MOUSE_USAGE.middle, down: false, delay: 20 },
          { usage: MOUSE_USAGE.right, down: true, delay: 15 },
          { usage: MOUSE_USAGE.right, down: false, delay: 3 },
        ],
      },
    ];
    const encoded = encodeMacroStore(input);
    const padded = new Uint8Array(STORE_BLOCK);
    padded.set(encoded);
    expect(macroStoreSpan(padded)).toBe(encoded.length);
    const { macros, warnings } = decodeMacroStore(padded);
    expect(warnings).toEqual([]);
    expect(macros).toHaveLength(2);
    expect(macros[0].name).toBe('CopyPaste');
    expect(macros[0].events).toEqual(input[0].events);
    expect(macros[1].name).toBe('Clicks');
    expect(macros[1].events).toEqual(input[1].events);
  });

  it('decodeMacroStore gracefully handles erased flash (0x00 / 0xFF), truncated entries, and unknown event types', () => {
    expect(decodeMacroStore(new Uint8Array(512))).toEqual({ macros: [], warnings: [] });
    expect(decodeMacroStore(new Uint8Array(512).fill(0xff))).toEqual({ macros: [], warnings: [] });

    // Truncated directory pointing past buffer length.
    const bad = new Uint8Array(16);
    new DataView(bad.buffer).setUint16(0, 4, true);
    new DataView(bad.buffer).setUint16(2, 999, true);
    expect(decodeMacroStore(bad)).toEqual({ macros: [], warnings: [] });

    // Unknown event type (type = 5) is skipped with a warning while valid events survive.
    const encoded = encodeMacroStore([{ id: 'x', name: 'Mix', events: [{ usage: 4, down: true, delay: 10 }, { usage: 4, down: false, delay: 10 }] }]);
    // Corrupt the first event's type nibble to 5.
    const firstEvAt = 4 + 1 + 2 * 3;
    encoded[firstEvAt] = (encoded[firstEvAt] & 0x8f) | (5 << 4);
    const res = decodeMacroStore(encoded);
    expect(res.macros).toHaveLength(1);
    expect(res.macros[0].events).toEqual([{ usage: 4, down: false, delay: 10 }]);
    expect(res.warnings).toHaveLength(1);
  });

  it('Mk75Wireless reads back per-key colours (0x42) and multi-block macro store (0x43)', async () => {
    const io = new MockWirelessIO(0);
    const dev = new Mk75Wireless(new WirelessLink(io, 0x13, undefined, fastWireless), '3632', undefined, 0);

    // Per-key colours round-trip.
    const colours = new Map<number, RGB>([
      [0, [255, 10, 20]],
      [42, [0, 180, 255]],
    ]);
    await dev.writeLedMatrix(buildLedMatrix(colours));
    expect(parseLedMatrix(await dev.readLedMatrix())).toEqual({ 0: [255, 10, 20], 42: [0, 180, 255] });

    // Multi-block macro store (> 512 bytes) round-trips across 2 blocks.
    const bigMacro: Macro = {
      id: 'big',
      name: 'LongSeq',
      events: Array.from({ length: 140 }, (_, i) => ({ usage: 4 + (i % 20), down: i % 2 === 0, delay: 15 })),
    };
    const plan = planMacros(new Map([[9, { macroId: 'big', mode: RepeatMode.Once }]]), [bigMacro], 'store');
    expect(plan.pages.length).toBe(2);
    await dev.writeMacroPages(plan.pages);
    const rawStore = await dev.readMacroStore();
    expect(rawStore.length).toBe(1024);
    const decoded = decodeMacroStore(rawStore);
    expect(decoded.macros).toHaveLength(1);
    expect(decoded.macros[0].name).toBe('LongSeq');
    expect(decoded.macros[0].events).toEqual(bigMacro.events);

    // Combo 0x15 receiver refuses macro store readback cleanly.
    const combo = new Mk75Wireless(new WirelessLink(new MockWirelessIO(0), 0x15, undefined, fastWireless), 'combo', undefined, 0);
    await expect(combo.readMacroStore()).rejects.toThrow(/receiver type/);
  });

  it('Mk75G5Wired reads back per-key colours (0x86) and multi-block macro store (0x85)', async () => {
    const chunks = new Map<string, Uint8Array>();
    let reply = new Uint8Array(G5_FRAME_LEN);
    const t: FeatureTransport = {
      name: 'Fake G5 readback',
      featureSize: (id) => (id === 0x06 ? G5_FRAME_LEN : undefined),
      async sendFeature(_id, data) {
        const [cmd, sub, , , index] = data;
        const len = data[5] | (data[6] << 8);
        const key = `${cmd & 0x7f}/${sub}/${index}`;
        if (cmd & 0x80) {
          reply = new Uint8Array(G5_FRAME_LEN);
          reply.set(data.subarray(0, 7));
          reply.set((chunks.get(key) ?? new Uint8Array(len)).subarray(0, len), 7);
        } else {
          chunks.set(key, data.slice(7, 7 + len));
        }
      },
      async receiveFeature() {
        return new Uint8Array(reply);
      },
      async close() {},
    };
    const dev = new Mk75G5Wired(t, { readDelayMs: 0, writeDelayMs: 0 });
    await dev.writeLedMatrix(buildLedMatrix(new Map([[5, [100, 200, 50]]])));
    expect(parseLedMatrix(await dev.readLedMatrix())).toEqual({ 5: [100, 200, 50] });

    const m: Macro = { id: 'a', name: 'Test', events: [{ usage: 4, down: true, delay: 10 }, { usage: 4, down: false, delay: 10 }] };
    const plan = planMacros(new Map([[0, { macroId: 'a', mode: RepeatMode.Once }]]), [m], 'store');
    await dev.writeMacroPages(plan.pages);
    const decoded = decodeMacroStore(await dev.readMacroStore());
    expect(decoded.macros).toHaveLength(1);
    expect(decoded.macros[0].name).toBe('Test');
    expect(decoded.macros[0].events).toEqual(m.events);
  });
});
