import { describe, expect, it, vi } from 'vitest';
import { defaultEcoSettings } from '../protocol/eco';
import { Mk75 } from '../protocol/mk75';
import { MockMk75 } from '../protocol/mock';
import { WirelessLink } from '../protocol/wireless/link';
import { Mk75Wireless } from '../protocol/wireless/mk75Wireless';
import { MockWirelessIO } from '../protocol/wireless/mockWireless';
import type { EcoStoreState } from './ecoStore';
import { canAutoResumeKind, createLiveStore, ECO_LIVE_FRAME_MS, LIVE_FRAME_MS, type LiveStorage } from './liveStore';
import type { DeviceApi, DeviceSnapshot } from './useDevice';

async function makeApi(kind: 'wired' | 'wireless' = 'wired') {
  if (kind === 'wired') {
    const mock = new MockMk75();
    const dev = new Mk75(mock, { readDelayMs: 0, writeDelayMs: 0 });
    const snap: DeviceSnapshot = { profile: await dev.readProfile(), matrix: await dev.readKeyMatrix(), rgbTable: await dev.readRgbTable() };
    const api = makeDeviceApi(dev, snap);
    return { mock, dev, snap, api };
  }
  const io = new MockWirelessIO();
  const dev = new Mk75Wireless(new WirelessLink(io, 0x13, undefined, { pace: 0, livePace: 0, ackMs: 30, readMs: 30, gapMs: 10, retryMs: 0 }), '3632');
  const snap: DeviceSnapshot = { profile: await dev.readProfile(), matrix: await dev.readKeyMatrix(), rgbTable: await dev.readRgbTable() };
  const api = makeDeviceApi(dev, snap);
  return { io, dev, snap, api };
}

function makeDeviceApi(dev: Mk75 | Mk75Wireless | null, snap: DeviceSnapshot | null): DeviceApi {
  return {
    dev,
    modelId: null,
    snap,
    setSnap: () => undefined,
    busy: null,
    error: null,
    setError: vi.fn(),
    log: [],
    push: vi.fn(),
    run: async (_label, fn) => fn(),
    connect: async () => undefined,
    connectDemo: async () => undefined,
    reconnect: async () => undefined,
    grantedDevices: async () => [],
    disconnect: async () => undefined,
    refresh: async () => undefined,
    isDemo: true,
  };
}

function makeControlledTicker() {
  let cb: (() => void) | null = null;
  let intervalMs = 0;
  let stopped = false;
  const ticker = (ms: number, onTick: () => void) => {
    intervalMs = ms;
    cb = onTick;
    stopped = false;
    return {
      kind: 'interval' as const,
      stop() {
        stopped = true;
        cb = null;
      },
    };
  };
  return {
    ticker,
    tick: async () => {
      await cb?.();
    },
    get intervalMs() {
      return intervalMs;
    },
    get stopped() {
      return stopped;
    },
  };
}

describe('liveStore (persistent live effects across tabs)', () => {
  it('streams frames across subscriber changes and stops cleanly with profile restore', async () => {
    const { mock, dev, api } = await makeApi('wired');
    const writeProfileSpy = vi.spyOn(dev, 'writeProfile');
    const ctrl = makeControlledTicker();
    const batteryLive: boolean[] = [];
    let nowMs = 1000;
    const ecoState: EcoStoreState = { settings: defaultEcoSettings(), active: null, snoozedUntilCharge: false, banner: false };

    const store = createLiveStore({
      ticker: ctrl.ticker,
      now: () => nowMs,
      setBatteryLive: (on) => batteryLive.push(on),
      notifier: vi.fn(),
      getEco: () => ecoState,
    });

    const headerEvents: boolean[] = [];
    const unsubHeader = store.subscribeHeader(() => headerEvents.push(store.getHeader().running));

    // Simulate LiveTab subscribing to preview, then unmounting (unsubscribing) while streaming continues.
    const previewUnsub = store.subscribePreview(() => undefined);
    store.start(api);
    expect(store.get().running).toBe(true);
    expect(store.getHeader()).toMatchObject({ running: true, label: 'Rainbow wave', targetTab: 'Live effects' });
    expect(batteryLive.at(-1)).toBe(true);
    expect(ctrl.intervalMs).toBe(LIVE_FRAME_MS);

    await ctrl.tick();
    expect(mock!.liveFrames).toBe(1);

    // Leaving LiveTab unsubscribes preview; streaming continues uninterrupted.
    previewUnsub();
    nowMs += 100;
    await ctrl.tick();
    expect(mock!.liveFrames).toBe(2);
    expect(store.get().running).toBe(true);
    // Header did not re-render for frame ticks!
    expect(headerEvents).toEqual([true]);

    // Stopping from the header restores the saved profile.
    await store.stop(api);
    expect(store.get().running).toBe(false);
    expect(ctrl.stopped).toBe(true);
    expect(batteryLive.at(-1)).toBe(false);
    expect(writeProfileSpy).toHaveBeenCalledTimes(1);
    expect(headerEvents).toEqual([true, false]);
    unsubHeader();
  });

  it('reacts to Eco pause and throttle even when LiveTab is not mounted', async () => {
    const { dev, api } = await makeApi('wired');
    const writeProfileSpy = vi.spyOn(dev, 'writeProfile');
    const ctrl = makeControlledTicker();
    const batteryLive: boolean[] = [];
    const ecoState: EcoStoreState = {
      settings: { ...defaultEcoSettings(), live: 'throttle' },
      active: null,
      snoozedUntilCharge: false,
      banner: false,
    };

    const store = createLiveStore({
      ticker: ctrl.ticker,
      now: () => 1000,
      setBatteryLive: (on) => batteryLive.push(on),
      notifier: vi.fn(),
      getEco: () => ecoState,
    });

    store.start(api);
    expect(ctrl.intervalMs).toBe(LIVE_FRAME_MS);

    // Eco activates with throttle -> switches ticker to ECO_LIVE_FRAME_MS without stopping.
    ecoState.active = { since: '2026-12-29T00:00:00Z', level: 15, profile: [], sideLights: [], deferred: false };
    store.syncContext(api, ecoState);
    expect(store.get().running).toBe(true);
    expect(store.get().ecoThrottled).toBe(true);
    expect(ctrl.intervalMs).toBe(ECO_LIVE_FRAME_MS);

    // Eco switches to pause -> stops streaming, records ecoPausedAt, and restores saved profile.
    ecoState.settings = { ...ecoState.settings, live: 'pause' };
    store.syncContext(api, ecoState);
    expect(store.get().running).toBe(false);
    expect(store.get().ecoPausedAt).toBe(15);
    expect(batteryLive.at(-1)).toBe(false);
    expect(writeProfileSpy).toHaveBeenCalledTimes(1);
  });

  it('cleans up ticker and battery live tag on device disconnect', async () => {
    const { api } = await makeApi('wireless');
    const ctrl = makeControlledTicker();
    const batteryLive: boolean[] = [];
    const ecoState: EcoStoreState = { settings: defaultEcoSettings(), active: null, snoozedUntilCharge: false, banner: false };

    const store = createLiveStore({
      ticker: ctrl.ticker,
      now: () => 1000,
      setBatteryLive: (on) => batteryLive.push(on),
      notifier: vi.fn(),
      getEco: () => ecoState,
    });

    store.start(api);
    expect(store.get().running).toBe(true);

    const disconnectedApi = makeDeviceApi(null, null);
    store.syncContext(disconnectedApi, ecoState);
    expect(store.get().running).toBe(false);
    expect(ctrl.stopped).toBe(true);
    expect(batteryLive.at(-1)).toBe(false);
  });

  it('coordinates mutual exclusion with GIF playback', async () => {
    const { api } = await makeApi('wired');
    const ctrl = makeControlledTicker();
    const ecoState: EcoStoreState = { settings: defaultEcoSettings(), active: null, snoozedUntilCharge: false, banner: false };

    const store = createLiveStore({
      ticker: ctrl.ticker,
      now: () => 1000,
      setBatteryLive: vi.fn(),
      notifier: vi.fn(),
      getEco: () => ecoState,
    });

    store.start(api);
    expect(store.get().running).toBe(true);

    // Starting GIF playback stops the active live effect cleanly.
    const gifStopped = vi.fn();
    store.registerGifPlayback('nyan.gif', gifStopped);
    expect(store.get().running).toBe(false);
    expect(ctrl.stopped).toBe(true);
    expect(store.getHeader()).toMatchObject({ running: true, label: 'nyan.gif', targetTab: 'Per-key RGB' });

    // Starting a live effect again stops the active GIF playback first.
    store.start(api);
    expect(gifStopped).toHaveBeenCalledTimes(1);
    expect(store.get().running).toBe(true);
    expect(store.getHeader()).toMatchObject({ running: true, targetTab: 'Live effects' });
    store.stopSilently();
  });

  it('stopSilently stops streaming without overwriting newly saved profiles', async () => {
    const { dev, api } = await makeApi('wired');
    const writeProfileSpy = vi.spyOn(dev, 'writeProfile');
    const ctrl = makeControlledTicker();
    const ecoState: EcoStoreState = { settings: defaultEcoSettings(), active: null, snoozedUntilCharge: false, banner: false };

    const store = createLiveStore({
      ticker: ctrl.ticker,
      now: () => 1000,
      setBatteryLive: vi.fn(),
      notifier: vi.fn(),
      getEco: () => ecoState,
    });

    store.start(api);
    store.stopSilently();
    expect(store.get().running).toBe(false);
    expect(ctrl.stopped).toBe(true);
    expect(writeProfileSpy).not.toHaveBeenCalled();
  });

  it('auto-resumes eligible live effects on desktop startup/reconnect when opted in (feature 09)', async () => {
    const map = new Map<string, string>();
    const memStorage: LiveStorage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => void map.set(k, v),
    };
    const ecoState: EcoStoreState = { settings: defaultEcoSettings(), active: null, snoozedUntilCharge: false, banner: false };
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

    // Session 1: user enables auto-resume, picks Breathing effect, starts it, then unplugs keyboard.
    const ctrl1 = makeControlledTicker();
    const s1 = createLiveStore({
      ticker: ctrl1.ticker,
      now: () => 1000,
      setBatteryLive: vi.fn(),
      notifier: vi.fn(),
      getEco: () => ecoState,
      desktopPlatform: () => 'win32',
      storage: memStorage,
      autoResumeDelayMs: 15,
    });
    const first = await makeApi('wired');
    s1.setAutoResume(true);
    s1.patch({ kind: 'effects', rtMode: 'Breathing' });
    s1.start(first.api);
    expect(s1.get().running).toBe(true);
    // Disconnect preserves wasRunning for replug.
    s1.syncContext(makeDeviceApi(null, null), ecoState);
    expect(s1.get().running).toBe(false);
    expect(s1.get().wasRunning).toBe(true);

    // Session 2 (e.g. after reboot or replug): new store loads persisted config and auto-resumes after delay.
    const ctrl2 = makeControlledTicker();
    const s2 = createLiveStore({
      ticker: ctrl2.ticker,
      now: () => 2000,
      setBatteryLive: vi.fn(),
      notifier: vi.fn(),
      getEco: () => ecoState,
      desktopPlatform: () => 'win32',
      storage: memStorage,
      autoResumeDelayMs: 15,
    });
    expect(s2.get().autoResume).toBe(true);
    expect(s2.get().rtMode).toBe('Breathing');
    expect(s2.get().wasRunning).toBe(true);

    const second = await makeApi('wired');
    s2.syncContext(second.api, ecoState);
    expect(s2.get().running).toBe(false);
    await wait(40);
    expect(s2.get().running).toBe(true);

    // Explicit stop clears wasRunning so subsequent reconnect does NOT restart it.
    await s2.stop(second.api);
    expect(s2.get().wasRunning).toBe(false);
    s2.syncContext(makeDeviceApi(null, null), ecoState);
    const third = await makeApi('wired');
    s2.syncContext(third.api, ecoState);
    await wait(40);
    expect(s2.get().running).toBe(false);
  });

  it('restricts auto-resume to prompt-free modes and desktop mode only', () => {
    expect(canAutoResumeKind('effects', 'win32')).toBe(true);
    expect(canAutoResumeKind('signals', 'darwin')).toBe(true);
    expect(canAutoResumeKind('custom', 'linux')).toBe(true);
    expect(canAutoResumeKind('music', 'win32')).toBe(true);
    expect(canAutoResumeKind('music', 'darwin')).toBe(false);
    expect(canAutoResumeKind('music', null)).toBe(false);
    expect(canAutoResumeKind('screen', 'win32')).toBe(false);
  });
});
