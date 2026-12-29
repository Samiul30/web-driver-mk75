import { afterEach, describe, expect, it } from 'vitest';
import { openMk75 } from './connect';
import { MK75_USB } from './transport';
import { buildPacket } from './wireless/packet';
import { WIRELESS_USAGE } from './wireless/webhid';

function makeWirelessHid(productId: number, onlineReply?: number) {
  const listeners = new Set<(e: HIDInputReportEvent) => void>();
  const sent: { reportId: number; data: Uint8Array }[] = [];
  let opened = false;
  let closed = false;
  const dev = {
    vendorId: MK75_USB.wirelessVendorId,
    productId,
    productName: productId === MK75_USB.bluetoothProductId ? 'MK75-5.0' : 'MK75 2.4G',
    get opened() {
      return opened;
    },
    collections: [
      {
        usagePage: WIRELESS_USAGE.usagePage,
        usage: WIRELESS_USAGE.usage,
        outputReports: [{ reportId: 0x13, items: [{ reportSize: 8, reportCount: 19 }] }],
      },
    ],
    async open() {
      opened = true;
    },
    async close() {
      opened = false;
      closed = true;
    },
    async sendReport(reportId: number, data: BufferSource) {
      const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data as ArrayBuffer);
      sent.push({ reportId, data: bytes });
      if (bytes[0] === 0x07 && onlineReply !== undefined) {
        const reply = buildPacket(0x13, 0x07, 1, 0, 0, Uint8Array.of(onlineReply));
        setTimeout(() => {
          const ev = { reportId: 0x13, data: new DataView(reply.buffer) } as unknown as HIDInputReportEvent;
          listeners.forEach((fn) => fn(ev));
        }, 0);
      }
    },
    addEventListener(type: string, cb: EventListenerOrEventListenerObject) {
      if (type === 'inputreport' && typeof cb === 'function') listeners.add(cb as (e: HIDInputReportEvent) => void);
    },
    removeEventListener(type: string, cb: EventListenerOrEventListenerObject) {
      if (type === 'inputreport' && typeof cb === 'function') listeners.delete(cb as (e: HIDInputReportEvent) => void);
    },
  } as unknown as HIDDevice;
  return { dev, sent, isClosed: () => closed };
}

const origHid = Object.getOwnPropertyDescriptor(globalThis.navigator, 'hid');

function mockHid(devices: HIDDevice[]) {
  Object.defineProperty(globalThis.navigator, 'hid', {
    configurable: true,
    value: { getDevices: async () => devices },
  });
}

afterEach(() => {
  if (origHid) Object.defineProperty(globalThis.navigator, 'hid', origHid);
  else delete (globalThis.navigator as { hid?: unknown }).hid;
});

describe('openMk75 wireless connect', () => {
  it('skips the unanswered 0x07 online probe over Bluetooth (issue #50)', async () => {
    const bt = makeWirelessHid(MK75_USB.bluetoothProductId);
    mockHid([bt.dev]);
    const dev = await openMk75([bt.dev]);
    expect(dev.connection).toBe('bluetooth');
    expect(bt.sent).toHaveLength(0);
    await dev.transport.close();
  });

  it('still checks 0x07 online on the 2.4 GHz receiver and closes the handle when offline', async () => {
    const online = makeWirelessHid(MK75_USB.wirelessProductId, 1);
    mockHid([online.dev]);
    const dev = await openMk75([online.dev]);
    expect(dev.connection).toBe('receiver');
    expect(online.sent.map((s) => s.data[0])).toEqual([0x07]);
    await dev.transport.close();

    const offline = makeWirelessHid(MK75_USB.wirelessProductId, 0);
    mockHid([offline.dev]);
    await expect(openMk75([offline.dev])).rejects.toThrow(/receiver is connected but the keyboard is not/);
    expect(offline.isClosed()).toBe(true);
  });
});
