import { afterEach, describe, expect, it } from 'vitest';
import { isMk75HidDevice, openMk75 } from './connect';
import { G5_FRAME_LEN, G5_REPORT, Mk75G5Wired } from './g5Wired';
import { MK75_USB, type FeatureTransport } from './transport';
import { WirelessLink } from './wireless/link';
import { Mk75Wireless } from './wireless/mk75Wireless';
import { buildPacket } from './wireless/packet';
import { WebHidReportIO, WIRELESS_USAGE } from './wireless/webhid';

function fakeHid(vendorId: number, productId: number, collections: Partial<HIDCollectionInfo>[] = []): HIDDevice {
  return {
    vendorId,
    productId,
    productName: 'Fake HID',
    opened: false,
    collections: collections as HIDCollectionInfo[],
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HIDDevice;
}

describe('HID device matching & ownership', () => {
  it('isMk75HidDevice matches MK75 cable, receiver, and Bluetooth vendor interfaces only', () => {
    const wiredVendor = fakeHid(0x258a, 0x010c, [{ usagePage: 0xff00, usage: 0x01 }]);
    const wiredKeyboard = fakeHid(0x258a, 0x010c, [{ usagePage: 0x01, usage: 0x06 }]);
    const receiver = fakeHid(0x3554, 0xfa09, [{ usagePage: 0xff02, usage: 0x02 }]);
    const bluetooth = fakeHid(0x3554, 0xfa07, [{ usagePage: 0xff02, usage: 0x02 }]);
    const mouse = fakeHid(0x046d, 0xc52b, [{ usagePage: 0x01, usage: 0x02 }]);

    expect(isMk75HidDevice(wiredVendor)).toBe(true);
    expect(isMk75HidDevice(wiredKeyboard)).toBe(false);
    expect(isMk75HidDevice(receiver)).toBe(true);
    expect(isMk75HidDevice(bluetooth)).toBe(true);
    expect(isMk75HidDevice(mouse)).toBe(false);
  });

  it('WebHidReportIO and Mk75Wireless.transport.owns only claim their own HIDDevice', () => {
    const mine = fakeHid(0x3554, 0xfa09, [{ usagePage: 0xff02, usage: 0x02 }]);
    const other = fakeHid(0x046d, 0xc52b);
    const io = new WebHidReportIO(mine, 19);
    const dev = new Mk75Wireless(new WirelessLink(io, 0x13), '3632');
    expect(io.owns(mine)).toBe(true);
    expect(io.owns(other)).toBe(false);
    expect(dev.transport.owns?.(mine)).toBe(true);
    expect(dev.transport.owns?.(other)).toBe(false);
  });

  it('Mk75G5Wired forwards transport.owns from FeatureTransport', () => {
    const mine = fakeHid(0x258a, 0x010c, [{ usagePage: 0xff00 }]);
    const other = fakeHid(0x046d, 0xc52b);
    const t: FeatureTransport = {
      name: 'Fake G5',
      featureSize: (id) => (id === G5_REPORT ? G5_FRAME_LEN : undefined),
      async sendFeature() {},
      async receiveFeature() {
        return new Uint8Array(G5_FRAME_LEN);
      },
      owns: (d) => d === mine,
      async close() {},
    };
    const dev = new Mk75G5Wired(t);
    expect(dev.transport.owns?.(mine)).toBe(true);
    expect(dev.transport.owns?.(other)).toBe(false);
  });
});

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
