/**
 * Global live-lighting engine store so live effects, music visualizer, screen sync, signals/timer, custom
 * effects, and GIF playback keep streaming while the user switches tabs or opens the Guide (feature 02).
 *
 * Exposes three subscription granularities via `useSyncExternalStore`:
 *  - `useLive()`        — full config & status (subscribed by LiveTab)
 *  - `useLivePreview()` — 16 fps key preview colours (subscribed ONLY by LiveTab)
 *  - `useLiveHeader()`  — compact `{ running, label, timerLeft, targetTab }` (subscribed by App header,
 *                         never re-renders for preview frames or 1 Hz FPS ticks)
 */
import { useEffect, useSyncExternalStore } from 'react';
import { keyIndexForCode } from '../device/codeMap';
import { renderEffect } from '../protocol/effectDesigner';
import { fromHex } from '../protocol/lighting';
import { compose, frameToFill, MusicVisualizer, RtEffect, type ColorSource, type MusicMode, type RtMode } from '../protocol/live';
import { ScreenSync, type ScreenMode } from '../protocol/screenSync';
import { batteryColours, clockColours, coloursToFrame, timerColours } from '../protocol/signals';
import { batteryStore } from './batteryStore';
import { ecoStore, useEco, type EcoStoreState } from './ecoStore';
import { effectStore } from './effectStore';
import { loadPerKey, perKeyMap } from './perKeyStore';
import { startTicker, type Ticker } from './ticker';
import type { DeviceApi } from './useDevice';

export const LIVE_FRAME_MS = 30; // ~33 fps (vendor streams ~50 fps)
export const ECO_LIVE_FRAME_MS = 100; // ~10 fps while eco mode throttles live streaming
export const AUTO_RESUME_DELAY_MS = 1200; // brief settle delay after keyboard connect before restarting live effect
const LIVE_STORAGE_KEY = 'mk75.live.v1';
const SCREEN_W = 32;
const SCREEN_H = 12;

export type LiveKind = 'effects' | 'music' | 'screen' | 'signals' | 'custom';
export type LiveSource = 'solid' | 'rainbow' | 'perkey';
export type LiveSignal = 'timer' | 'clock' | 'battery';

/** Modes that can restart without a browser share prompt (music loopback is prompt-free on Windows desktop). */
export function canAutoResumeKind(kind: LiveKind, desktopPlatform: string | null): boolean {
  if (kind === 'effects' || kind === 'signals' || kind === 'custom') return true;
  if (kind === 'music') return desktopPlatform === 'win32';
  return false;
}

export interface LiveConfig {
  kind: LiveKind;
  customId: string;
  signal: LiveSignal;
  timerMin: number;
  screenMode: ScreenMode;
  screenSmooth: number;
  saturation: number;
  rtMode: RtMode;
  musicMode: MusicMode;
  source: LiveSource;
  color: string;
  speed: number;
  brightness: number;
  gain: number;
  smooth: number;
  autoGain: boolean;
}

export interface LiveState extends LiveConfig {
  running: boolean;
  audioLabel: string | null;
  screenLabel: string | null;
  battery: { level: number; charging: boolean } | null;
  timerLeft: string | null;
  fps: number;
  sentFps: number;
  ecoPausedAt: number | null;
  ecoOverrideSince: string | null;
  ecoThrottled: boolean;
  gifLabel: string | null;
  /** Desktop-only opt-in: automatically restart the last eligible live effect after login / keyboard reconnect. */
  autoResume: boolean;
  /** Whether a live effect was running when last started/disconnected (cleared on explicit stop). */
  wasRunning: boolean;
}

export interface LiveHeaderState {
  running: boolean;
  label: string;
  timerLeft: string | null;
  targetTab: 'Live effects' | 'Per-key RGB';
}

export interface LiveStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface LiveDeps {
  ticker: (ms: number, onTick: () => void) => Ticker;
  now: () => number;
  setBatteryLive: (on: boolean) => void;
  notifier: (title: string, body: string) => void;
  getEco: () => EcoStoreState;
  desktopPlatform?: () => string | null;
  storage?: LiveStorage | null;
  autoResumeDelayMs?: number;
}

const defaultStorage = (): LiveStorage | null => {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
};

const defaultDeps = (): LiveDeps => ({
  ticker: startTicker,
  now: () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  setBatteryLive: (on) => batteryStore.setLive(on),
  notifier: (title, body) => {
    try {
      if (typeof Notification !== 'undefined' && Notification.permission === 'granted') new Notification(title, { body, icon: 'icon-192.png' });
    } catch {
      /* notifications unavailable */
    }
  },
  getEco: () => ecoStore.get(),
  desktopPlatform: () => (typeof window !== 'undefined' ? window.mk75Desktop?.platform ?? null : null),
  storage: defaultStorage(),
  autoResumeDelayMs: AUTO_RESUME_DELAY_MS,
});

interface PersistedLive {
  v: 1;
  autoResume: boolean;
  wasRunning: boolean;
  config: Partial<LiveConfig>;
}

const LIVE_KINDS: readonly LiveKind[] = ['effects', 'music', 'screen', 'signals', 'custom'];
const LIVE_SOURCES: readonly LiveSource[] = ['solid', 'rainbow', 'perkey'];
const LIVE_SIGNALS: readonly LiveSignal[] = ['timer', 'clock', 'battery'];

function loadPersisted(storage: LiveStorage | null | undefined): PersistedLive | null {
  if (!storage) return null;
  try {
    const raw = JSON.parse(storage.getItem(LIVE_STORAGE_KEY) || 'null');
    if (!raw || raw.v !== 1 || typeof raw.autoResume !== 'boolean') return null;
    const c = raw.config && typeof raw.config === 'object' ? (raw.config as Record<string, unknown>) : {};
    const config: Partial<LiveConfig> = {};
    if (LIVE_KINDS.includes(c.kind as LiveKind)) config.kind = c.kind as LiveKind;
    if (typeof c.customId === 'string') config.customId = c.customId;
    if (LIVE_SIGNALS.includes(c.signal as LiveSignal)) config.signal = c.signal as LiveSignal;
    if (typeof c.timerMin === 'number' && Number.isFinite(c.timerMin) && c.timerMin >= 1 && c.timerMin <= 180) config.timerMin = Math.round(c.timerMin);
    if (typeof c.rtMode === 'string') config.rtMode = c.rtMode as RtMode;
    if (typeof c.musicMode === 'string') config.musicMode = c.musicMode as MusicMode;
    if (LIVE_SOURCES.includes(c.source as LiveSource)) config.source = c.source as LiveSource;
    if (typeof c.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(c.color)) config.color = c.color;
    if (typeof c.speed === 'number' && Number.isFinite(c.speed)) config.speed = c.speed;
    if (typeof c.brightness === 'number' && Number.isFinite(c.brightness)) config.brightness = c.brightness;
    if (typeof c.gain === 'number' && Number.isFinite(c.gain)) config.gain = c.gain;
    if (typeof c.smooth === 'number' && Number.isFinite(c.smooth)) config.smooth = c.smooth;
    if (typeof c.autoGain === 'boolean') config.autoGain = c.autoGain;
    return { v: 1, autoResume: raw.autoResume, wasRunning: Boolean(raw.wasRunning), config };
  } catch {
    return null;
  }
}

function savePersisted(storage: LiveStorage | null | undefined, s: LiveState) {
  if (!storage) return;
  try {
    const payload: PersistedLive = {
      v: 1,
      autoResume: s.autoResume,
      wasRunning: s.wasRunning,
      config: {
        kind: s.kind,
        customId: s.customId,
        signal: s.signal,
        timerMin: s.timerMin,
        rtMode: s.rtMode,
        musicMode: s.musicMode,
        source: s.source,
        color: s.color,
        speed: s.speed,
        brightness: s.brightness,
        gain: s.gain,
        smooth: s.smooth,
        autoGain: s.autoGain,
      },
    };
    storage.setItem(LIVE_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    /* storage unavailable */
  }
}

function activeLabel(s: LiveConfig): string {
  if (s.kind === 'effects') return s.rtMode;
  if (s.kind === 'music') return s.musicMode;
  if (s.kind === 'screen') return 'Screen sync';
  if (s.kind === 'custom') {
    const fx = effectStore.get().find((e) => e.id === s.customId);
    return fx?.name ?? 'Custom effect';
  }
  if (s.signal === 'timer') return 'Timer';
  if (s.signal === 'clock') return 'Clock';
  return 'Battery signal';
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

export function createLiveStore(deps: LiveDeps = defaultDeps()) {
  const getPlatform = () => (deps.desktopPlatform ? deps.desktopPlatform() : null);
  const storage = deps.storage === undefined ? null : deps.storage;
  const persisted = loadPersisted(storage);

  let state: LiveState = {
    kind: 'effects',
    customId: effectStore.get()[0]?.id ?? '',
    signal: 'timer',
    timerMin: 25,
    screenMode: 'zones',
    screenSmooth: 0.5,
    saturation: 1.3,
    rtMode: 'Rainbow wave',
    musicMode: 'Spectrum bars',
    source: 'rainbow',
    color: '#3fdc5f',
    speed: 1,
    brightness: 1,
    gain: 1.5,
    smooth: 0.55,
    autoGain: true,
    ...(persisted?.config ?? {}),
    running: false,
    audioLabel: null,
    screenLabel: null,
    battery: null,
    timerLeft: null,
    fps: 0,
    sentFps: 0,
    ecoPausedAt: null,
    ecoOverrideSince: null,
    ecoThrottled: false,
    gifLabel: null,
    autoResume: persisted?.autoResume ?? false,
    wasRunning: persisted?.wasRunning ?? false,
  };

  let preview = new Map<number, string>();
  let header: LiveHeaderState = { running: false, label: '', timerLeft: null, targetTab: 'Live effects' };

  const subs = new Set<() => void>();
  const previewSubs = new Set<() => void>();
  const headerSubs = new Set<() => void>();

  let currentApi: DeviceApi | null = null;
  let tickerHandle: Ticker | null = null;
  let autoResumeTimer: ReturnType<typeof setTimeout> | null = null;
  let activeFrameMs = LIVE_FRAME_MS;
  let keydownOff: (() => void) | null = null;
  let gifStop: (() => void) | null = null;
  let audio: { ctx: AudioContext; analyser: AnalyserNode; stream: MediaStream } | null = null;
  let screen: { stream: MediaStream; video: HTMLVideoElement; ctx: CanvasRenderingContext2D } | null = null;

  const effect = new RtEffect(state.rtMode, state.speed);
  const sync = new ScreenSync();
  const music = new MusicVisualizer(state.musicMode, state.gain, state.smooth, state.autoGain);
  const pressedAt = new Map<number, number>();

  let t0 = 0;
  let timerDone = false;

  function syncEngines() {
    effect.mode = state.rtMode;
    effect.speed = state.speed;
    Object.assign(sync, { mode: state.screenMode, smooth: state.screenSmooth, saturation: state.saturation });
    Object.assign(music, { mode: state.musicMode, gain: state.gain, smooth: state.smooth, autoGain: state.autoGain });
  }

  function computeHeader(): LiveHeaderState {
    if (state.gifLabel) {
      return { running: true, label: state.gifLabel, timerLeft: null, targetTab: 'Per-key RGB' };
    }
    if (!state.running) {
      return { running: false, label: '', timerLeft: null, targetTab: 'Live effects' };
    }
    return {
      running: true,
      label: activeLabel(state),
      timerLeft: state.kind === 'signals' && state.signal === 'timer' ? state.timerLeft : null,
      targetTab: 'Live effects',
    };
  }

  function emit(next: LiveState) {
    state = next;
    syncEngines();
    const nextHeader = computeHeader();
    const headerChanged =
      nextHeader.running !== header.running ||
      nextHeader.label !== header.label ||
      nextHeader.timerLeft !== header.timerLeft ||
      nextHeader.targetTab !== header.targetTab;
    if (headerChanged) {
      header = nextHeader;
      headerSubs.forEach((f) => f());
    }
    subs.forEach((f) => f());
  }

  function setPreview(next: Map<number, string>) {
    preview = next;
    previewSubs.forEach((f) => f());
  }

  function currentFrameMs(): number {
    const eco = deps.getEco();
    const overridden = !!eco.active && state.ecoOverrideSince === eco.active.since;
    const throttled = !!eco.active && !overridden && eco.settings.live === 'throttle';
    return throttled ? ECO_LIVE_FRAME_MS : LIVE_FRAME_MS;
  }

  function cancelAutoResume() {
    if (autoResumeTimer !== null) {
      clearTimeout(autoResumeTimer);
      autoResumeTimer = null;
    }
  }

  function stopTickerOnly() {
    tickerHandle?.stop();
    tickerHandle = null;
    keydownOff?.();
    keydownOff = null;
  }

  function attachKeydown() {
    keydownOff?.();
    keydownOff = null;
    if (typeof window === 'undefined') return;
    const kd = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      const led = keyIndexForCode(e.code);
      if (led !== undefined) {
        effect.press(led);
        pressedAt.set(led, deps.now() / 1000);
      }
    };
    window.addEventListener('keydown', kd);
    keydownOff = () => window.removeEventListener('keydown', kd);
  }

  function launchTicker(frameMs: number, resetTimer: boolean) {
    stopTickerOnly();
    const api = currentApi;
    if (!api?.dev) return;
    activeFrameMs = frameMs;
    if (resetTimer) {
      t0 = deps.now();
      timerDone = false;
    }
    let busy = false;
    let frames = 0;
    let sent = 0;
    let lastPreview = 0;
    let lastPreviewFrame: Uint8Array | null = null;
    let lastFps = deps.now();
    const perkey = perKeyMap(loadPerKey());
    const bins = new Uint8Array(128);
    let lastTimerLabel = state.timerLeft ?? '';

    attachKeydown();
    tickerHandle = deps.ticker(frameMs, async () => {
      const liveApi = currentApi;
      const dev = liveApi?.dev;
      if (!state.running || !dev || busy) return;
      busy = true;
      try {
        const now = deps.now();
        const t = (now - t0) / 1000;
        const c = state;
        const src: ColorSource =
          c.source === 'solid'
            ? { kind: 'solid', color: fromHex(c.color) }
            : c.source === 'perkey'
              ? { kind: 'perkey', colors: perkey, fallback: fromHex(c.color) }
              : { kind: 'rainbow' };
        let frame: Uint8Array;
        const bg = c.source === 'solid' ? fromHex(c.color) : ([60, 120, 90] as [number, number, number]);
        if (c.kind === 'custom') {
          const list = effectStore.get();
          const fx = list.find((e) => e.id === c.customId) ?? list[0];
          frame = coloursToFrame(renderEffect(fx, now / 1000, pressedAt), c.brightness);
        } else if (c.kind === 'signals') {
          if (c.signal === 'timer') {
            const total = c.timerMin * 60_000;
            const el = now - t0;
            frame = coloursToFrame(timerColours(el, total, bg), c.brightness);
            if (el >= total && !timerDone) {
              timerDone = true;
              deps.notifier('MK75 timer', `${c.timerMin} minutes are up.`);
            }
            const left = Math.max(0, Math.ceil((total - el) / 1000));
            const label = el >= total ? "Time's up" : `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} left`;
            if (label !== lastTimerLabel) {
              lastTimerLabel = label;
              emit({ ...state, timerLeft: label });
            }
          } else if (c.signal === 'clock') frame = coloursToFrame(clockColours(new Date(), bg), c.brightness);
          else frame = coloursToFrame(batteryColours(c.battery?.level ?? 0, !!c.battery?.charging, t, bg), c.brightness);
        } else if (c.kind === 'screen') {
          if (screen && screen.video.readyState >= 2) {
            screen.ctx.drawImage(screen.video, 0, 0, SCREEN_W, SCREEN_H);
            frame = sync.frame(screen.ctx.getImageData(0, 0, SCREEN_W, SCREEN_H), c.brightness);
          } else frame = new Uint8Array(378);
        } else {
          let intensity: Map<number, number>;
          if (c.kind === 'music') {
            if (audio) audio.analyser.getByteFrequencyData(bins);
            else bins.fill(0);
            intensity = music.intensities(bins, t);
          } else intensity = effect.intensities(t);
          frame = compose(intensity, src, t, c.brightness);
        }
        if (await dev.sendLiveFrame(frame)) sent++;
        frames++;
        const after = deps.now();
        if (previewSubs.size > 0 && after - lastPreview > 60) {
          if (!lastPreviewFrame || lastPreviewFrame.length !== frame.length || frame.some((b, i) => b !== lastPreviewFrame![i])) {
            lastPreviewFrame = new Uint8Array(frame);
            setPreview(frameToFill(frame));
          }
          lastPreview = after;
        }
        if (after - lastFps > 1000) {
          const nextFps = Math.round((frames * 1000) / (after - lastFps));
          const nextSent = Math.round((sent * 1000) / (after - lastFps));
          frames = 0;
          sent = 0;
          lastFps = after;
          if (nextFps !== state.fps || nextSent !== state.sentFps) emit({ ...state, fps: nextFps, sentFps: nextSent });
        }
      } catch (e) {
        stopTickerOnly();
        deps.setBatteryLive(false);
        emit({ ...state, running: false, fps: 0, sentFps: 0 });
        liveApi?.setError(`Live stream stopped: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        busy = false;
      }
    });
  }

  function stopAudio() {
    audio?.stream.getTracks().forEach((t) => t.stop());
    void audio?.ctx.close();
    audio = null;
    if (state.audioLabel !== null) emit({ ...state, audioLabel: null });
  }

  function stopScreen() {
    screen?.stream.getTracks().forEach((t) => t.stop());
    screen = null;
    if (state.screenLabel !== null) emit({ ...state, screenLabel: null });
  }

  async function startAudio(from: 'system' | 'mic', api?: DeviceApi) {
    stopAudio();
    const targetApi = api ?? currentApi;
    try {
      const stream =
        from === 'mic'
          ? await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } })
          : await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      stream.getVideoTracks().forEach((t) => t.stop());
      if (stream.getAudioTracks().length === 0) throw new Error('No audio was shared. In the share dialog, tick "Share system audio" / "Share tab audio".');
      const ctx = new AudioContext();
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.3;
      ctx.createMediaStreamSource(stream).connect(analyser);
      audio = { ctx, analyser, stream };
      emit({ ...state, audioLabel: stream.getAudioTracks()[0].label || (from === 'mic' ? 'Microphone' : 'Shared audio') });
      stream.getAudioTracks()[0].addEventListener('ended', stopAudio);
    } catch (e) {
      targetApi?.setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function startScreen(api?: DeviceApi) {
    stopScreen();
    const targetApi = api ?? currentApi;
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 30 }, audio: false });
      const video = document.createElement('video');
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      await video.play();
      const canvas = document.createElement('canvas');
      canvas.width = SCREEN_W;
      canvas.height = SCREEN_H;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('Canvas is not available');
      screen = { stream, video, ctx };
      const track = stream.getVideoTracks()[0];
      emit({ ...state, screenLabel: track.label && track.label.length <= 40 ? track.label : 'Shared screen' });
      track.addEventListener('ended', stopScreen);
    } catch (e) {
      if ((e as Error)?.name !== 'NotAllowedError') targetApi?.setError(e instanceof Error ? e.message : String(e));
    }
  }

  /**
   * Stop streaming immediately without rewriting `snap.profile` (used before Lighting/Per-key/Profile/Game mode
   * writes so the live ticker never paints over the newly saved effect, and on device disconnect).
   * Pass `keepAutoResume = true` on disconnect so replugging the keyboard can auto-resume when enabled.
   */
  function stopSilently(keepAutoResume = false) {
    cancelAutoResume();
    if (gifStop) {
      const fn = gifStop;
      gifStop = null;
      fn();
    }
    const nextWasRunning = keepAutoResume ? state.wasRunning : false;
    if (!state.running && !state.gifLabel && state.wasRunning === nextWasRunning) return;
    stopTickerOnly();
    deps.setBatteryLive(false);
    const next = { ...state, running: false, gifLabel: null, fps: 0, sentFps: 0, wasRunning: nextWasRunning };
    emit(next);
    if (!keepAutoResume) savePersisted(storage, next);
  }

  function start(api: DeviceApi) {
    cancelAutoResume();
    currentApi = api;
    if (!api.dev || !api.dev.canStream) return;
    // Stop any active GIF playback first so two tickers never fight over sendLiveFrame.
    if (gifStop) {
      const fn = gifStop;
      gifStop = null;
      fn();
    }
    if (state.kind === 'signals' && state.signal === 'timer' && typeof Notification !== 'undefined' && Notification.permission === 'default') {
      void Notification.requestPermission();
    }
    const eco = deps.getEco();
    const ecoOverrideSince = eco.active ? eco.active.since : state.ecoOverrideSince;
    const ecoThrottled = !!eco.active && ecoOverrideSince !== eco.active.since && eco.settings.live === 'throttle';
    const next = {
      ...state,
      running: true,
      gifLabel: null,
      ecoPausedAt: null,
      ecoOverrideSince,
      ecoThrottled,
      timerLeft: null,
      fps: 0,
      sentFps: 0,
      wasRunning: true,
    };
    emit(next);
    savePersisted(storage, next);
    deps.setBatteryLive(true);
    launchTicker(currentFrameMs(), true);
  }

  function canResume(api?: DeviceApi): boolean {
    const targetApi = api ?? currentApi;
    if (!targetApi?.dev?.canStream) return false;
    if (state.running || state.gifLabel) return false;
    if (state.kind === 'music') return Boolean(state.audioLabel) || canAutoResumeKind('music', getPlatform());
    if (state.kind === 'screen') return Boolean(state.screenLabel);
    return canAutoResumeKind(state.kind, getPlatform());
  }

  /** Resume the configured live effect (starting Windows loopback audio automatically if needed). */
  async function resume(api?: DeviceApi) {
    const targetApi = api ?? currentApi;
    if (!targetApi?.dev?.canStream || state.running) return;
    if (state.kind === 'music' && !state.audioLabel) {
      if (!canAutoResumeKind('music', getPlatform())) return;
      await startAudio('system', targetApi);
      if (!state.audioLabel) return;
    }
    if (state.kind === 'screen' && !state.screenLabel) return;
    if (!currentApi?.dev?.canStream) return;
    start(targetApi);
  }

  async function stop(api?: DeviceApi) {
    cancelAutoResume();
    const targetApi = api ?? currentApi;
    if (gifStop) {
      const fn = gifStop;
      gifStop = null;
      fn();
      emit({ ...state, gifLabel: null });
      deps.setBatteryLive(false);
      if (targetApi?.dev && targetApi.snap) {
        await targetApi.run('Restoring saved lighting', async () => {
          await targetApi.dev!.writeProfile(targetApi.snap!.profile);
        });
      }
      return;
    }
    if (!state.running) {
      if (state.wasRunning) {
        const next = { ...state, wasRunning: false };
        emit(next);
        savePersisted(storage, next);
      }
      return;
    }
    stopTickerOnly();
    deps.setBatteryLive(false);
    const next = { ...state, running: false, fps: 0, sentFps: 0, wasRunning: false };
    emit(next);
    savePersisted(storage, next);
    if (targetApi?.dev && targetApi.snap) {
      await targetApi.run('Restoring saved lighting', async () => {
        // The vendor sends no "stop" command; re-writing the stored profile brings the saved effect back at once.
        await targetApi.dev!.writeProfile(targetApi.snap!.profile);
      });
    }
  }

  /** Called by ImageToKeys when GIF keyboard streaming starts, ensuring mutual exclusion with live effects. */
  function registerGifPlayback(label: string, onStop: () => void) {
    if (state.running) {
      stopTickerOnly();
      emit({ ...state, running: false, fps: 0, sentFps: 0 });
    }
    gifStop = onStop;
    deps.setBatteryLive(true);
    emit({ ...state, gifLabel: label });
  }

  function unregisterGifPlayback(onStop?: () => void) {
    if (onStop && gifStop !== onStop) return;
    gifStop = null;
    if (!state.running) deps.setBatteryLive(false);
    if (state.gifLabel !== null) emit({ ...state, gifLabel: null });
  }

  /** Sync with latest DeviceApi (disconnect stops streaming cleanly, desktop reconnect auto-resumes on opt-in) and Eco mode. */
  function syncContext(api: DeviceApi, eco: EcoStoreState) {
    const prevDev = currentApi?.dev ?? null;
    currentApi = api;

    if (prevDev && prevDev !== api.dev) {
      stopSilently(true);
      stopAudio();
      stopScreen();
    }

    // Desktop-only opt-in: after initial connect/reconnect settles, restart the saved live effect.
    const platform = getPlatform();
    if (
      platform !== null &&
      api.dev &&
      api.dev.canStream &&
      api.snap &&
      prevDev !== api.dev &&
      state.autoResume &&
      state.wasRunning &&
      !state.running &&
      !state.gifLabel &&
      canAutoResumeKind(state.kind, platform) &&
      !(eco.active && eco.settings.live === 'pause')
    ) {
      cancelAutoResume();
      const targetDev = api.dev;
      const delay = deps.autoResumeDelayMs ?? AUTO_RESUME_DELAY_MS;
      autoResumeTimer = setTimeout(() => {
        autoResumeTimer = null;
        const latestApi = currentApi;
        if (!latestApi?.dev || latestApi.dev !== targetDev || !latestApi.snap || latestApi.busy) return;
        if (!state.autoResume || !state.wasRunning || state.running || state.gifLabel) return;
        const latestEco = deps.getEco();
        if (latestEco.active && latestEco.settings.live === 'pause') return;
        void resume(latestApi);
      }, delay);
    }

    if (!eco.active) {
      if (state.ecoPausedAt !== null || state.ecoOverrideSince !== null || state.ecoThrottled) {
        emit({ ...state, ecoPausedAt: null, ecoOverrideSince: null, ecoThrottled: false });
        if (state.running && activeFrameMs !== LIVE_FRAME_MS) launchTicker(LIVE_FRAME_MS, false);
      }
      return;
    }

    const overridden = state.ecoOverrideSince === eco.active.since;
    if (state.running && !overridden && eco.settings.live === 'pause') {
      const level = eco.active.level;
      stopTickerOnly();
      deps.setBatteryLive(false);
      emit({ ...state, running: false, ecoPausedAt: level, ecoThrottled: false, fps: 0, sentFps: 0 });
      if (api.dev && api.snap) void api.dev.writeProfile(api.snap.profile).catch(() => undefined);
      return;
    }

    const throttled = !overridden && eco.settings.live === 'throttle';
    if (throttled !== state.ecoThrottled) emit({ ...state, ecoThrottled: throttled });
    const wantMs = throttled ? ECO_LIVE_FRAME_MS : LIVE_FRAME_MS;
    if (state.running && activeFrameMs !== wantMs) launchTicker(wantMs, false);
  }

  return {
    get: (): LiveState => state,
    getPreview: (): Map<number, string> => preview,
    getHeader: (): LiveHeaderState => header,
    subscribe(f: () => void) {
      subs.add(f);
      return () => subs.delete(f);
    },
    subscribePreview(f: () => void) {
      previewSubs.add(f);
      return () => previewSubs.delete(f);
    },
    subscribeHeader(f: () => void) {
      headerSubs.add(f);
      return () => headerSubs.delete(f);
    },
    patch(p: Partial<LiveConfig>) {
      const next = { ...state, ...p };
      emit(next);
      savePersisted(storage, next);
    },
    setAutoResume(autoResume: boolean) {
      const next = { ...state, autoResume };
      emit(next);
      savePersisted(storage, next);
      if (!autoResume) cancelAutoResume();
    },
    activeLabel: () => activeLabel(state),
    canResume,
    resume,
    setBattery(battery: { level: number; charging: boolean } | null) {
      emit({ ...state, battery });
    },
    start,
    stop,
    stopSilently,
    startAudio,
    stopAudio,
    startScreen,
    stopScreen,
    registerGifPlayback,
    unregisterGifPlayback,
    syncContext,
    /** Restores saved profile synchronously on page unload when streaming. */
    onBeforeUnload() {
      if ((state.running || gifStop) && currentApi?.dev && currentApi.snap) {
        stopTickerOnly();
        void currentApi.dev.writeProfile(currentApi.snap.profile).catch(() => undefined);
      }
    },
  };
}

export const liveStore = createLiveStore();

export function useLive(): LiveState {
  return useSyncExternalStore(liveStore.subscribe, liveStore.get);
}

export function useLivePreview(): Map<number, string> {
  return useSyncExternalStore(liveStore.subscribePreview, liveStore.getPreview);
}

export function useLiveHeader(): LiveHeaderState {
  return useSyncExternalStore(liveStore.subscribeHeader, liveStore.getHeader);
}

/** Mounted once in App: keeps liveStore synced with device connection, Eco mode, laptop battery, and page unload. */
export function LiveReactor({ api }: { api: DeviceApi }) {
  const eco = useEco();
  const live = useLive();

  useEffect(() => {
    liveStore.syncContext(api, eco);
  }, [api, eco]);

  // Laptop battery (Chrome: navigator.getBattery) for the battery signal, even while on another tab.
  useEffect(() => {
    if (live.kind !== 'signals' || live.signal !== 'battery') return;
    const nav = navigator as Navigator & {
      getBattery?: () => Promise<{ level: number; charging: boolean; addEventListener(t: string, f: () => void): void; removeEventListener(t: string, f: () => void): void }>;
    };
    if (!nav.getBattery) return;
    let b: Awaited<ReturnType<NonNullable<typeof nav.getBattery>>> | null = null;
    const upd = () => b && liveStore.setBattery({ level: b.level, charging: b.charging });
    nav.getBattery().then((x) => {
      b = x;
      upd();
      x.addEventListener('levelchange', upd);
      x.addEventListener('chargingchange', upd);
    });
    return () => {
      b?.removeEventListener('levelchange', upd);
      b?.removeEventListener('chargingchange', upd);
    };
  }, [live.kind, live.signal]);

  useEffect(() => {
    const onUnload = () => liveStore.onBeforeUnload();
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, []);

  return null;
}
