import { describe, expect, it } from 'vitest';
import { decodeAction, describeAction, encodeAction, getKeyCode, LAYOUT_B_MOUSE_BUTTONS, setKeyCode } from './keycodes';
import { wiredToWireless, wirelessToWired } from './wireless/codes';
import { WirelessLink } from './wireless/link';
import { Mk75Wireless } from './wireless/mk75Wireless';
import { MockWirelessIO } from './wireless/mockWireless';

const fastWireless = { pace: 0, livePace: 0, ackMs: 30, readMs: 30, gapMs: 10, retryMs: 0 };

describe('Layout B Tap/Hold layer (layer 3), threshold 0x16 & extra mouse actions (feature 08)', () => {
  it('round-trips Layout B extra mouse codes (double/triple click, scroll up/down)', () => {
    const pairs: [number, number, string][] = [
      [5, 0x32020101, 'Double click'],
      [6, 0x32030101, 'Triple click'],
      [7, 0x00000801, 'Scroll up'],
      [8, 0x00000901, 'Scroll down'],
    ];
    expect(LAYOUT_B_MOUSE_BUTTONS.map((m) => m.button)).toEqual([5, 6, 7, 8]);
    for (const [button, wlCode, label] of pairs) {
      const wired = encodeAction({ kind: 'mouse', button });
      expect(decodeAction(wired)).toEqual({ kind: 'mouse', button });
      expect(describeAction({ kind: 'mouse', button })).toBe(label);
      expect(wiredToWireless(wired)).toBe(wlCode);
      expect(wirelessToWired(wlCode)).toBe(wired);
    }
  });

  it('reads and writes Tap/Hold layer 3 while keeping trailer A55A0000 and blocking protected 07/0D cells', async () => {
    const io = new MockWirelessIO(0);
    // Put a protected firmware cell (type 0x07) at key 8 on layer 3.
    new DataView(io.layers[3].buffer).setUint32(8 * 4, 0x16000007, true);
    const dev = new Mk75Wireless(new WirelessLink(io, 0x13, undefined, fastWireless), '3632', undefined, 0);
    expect(dev.caps.mouseExtras).toBe(true);

    const base0 = new Uint8Array(io.layers[0]);
    const fn1 = new Uint8Array(io.layers[1]);
    const tap = await dev.readTapLayer();
    // Remap Caps Lock (index 3) to Left Ctrl and key 10 to Scroll Up on layer 3.
    let next = setKeyCode(tap, 3, encodeAction({ kind: 'modifier', usage: 0xe0 }));
    next = setKeyCode(next, 10, encodeAction({ kind: 'mouse', button: 7 }));
    await dev.writeTapLayer(next);

    const dv = new DataView(io.layers[3].buffer);
    expect(dv.getUint32(3 * 4, true)).toBe(0x00000100); // LCtrl alone
    expect(dv.getUint32(10 * 4, true)).toBe(0x00000801); // Scroll up
    expect(dv.getUint32(508, true)).toBe(0xa55a0000); // trailer preserved
    expect(io.layers[0]).toEqual(base0);
    expect(io.layers[1]).toEqual(fn1);

    // Read back decodes to the wired view cleanly.
    const back = await dev.readTapLayer();
    expect(getKeyCode(back, 10)).toBe(encodeAction({ kind: 'mouse', button: 7 }));

    // Protected 07 cell on layer 3 cannot be overwritten.
    await expect(dev.writeTapLayer(setKeyCode(back, 8, encodeAction({ kind: 'key', usage: 4, mods: 0 })))).rejects.toThrow(/keyboard function/);
  });

  it('reads and writes tap/hold threshold byte 0x16 without disturbing neighbouring LED-block bytes', async () => {
    const io = new MockWirelessIO(0);
    const dev = new Mk75Wireless(new WirelessLink(io, 0x13, undefined, fastWireless), '3632', undefined, 0);
    const before = new Uint8Array(io.led);
    expect(await dev.readTapThreshold()).toBe(0);

    await dev.writeTapThreshold(42);
    expect(await dev.readTapThreshold()).toBe(42);
    expect(io.led[0x16]).toBe(42);
    before[0x16] = 42;
    expect(io.led).toEqual(before); // 0x03, 0x12..0x15, 0x18, 0x1A all untouched

    await expect(dev.writeTapThreshold(-1)).rejects.toThrow(RangeError);
    await expect(dev.writeTapThreshold(256)).rejects.toThrow(RangeError);
  });
});
