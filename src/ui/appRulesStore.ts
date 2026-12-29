/**
 * Per-app automatic switching rules stored in localStorage (`mk75.apprules.v1`) and included in backups (feature 09).
 * Also tracks the most recently observed foreground desktop app and exposes a manual-override notification hook
 * so DesktopBridge's dwell state machine respects user clicks in the UI or tray.
 */
import { useSyncExternalStore } from 'react';
import {
  defaultAppRulesSettings,
  MAX_APP_RULES,
  MAX_DWELL_MS,
  MIN_DWELL_MS,
  parseAppRules,
  type AppRule,
  type AppRulesSettings,
} from '../protocol/appRules';
import type { DesktopActiveApp } from '../env';

const KEY = 'mk75.apprules.v1';

function load(): AppRulesSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) || 'null');
    return parseAppRules(raw) ?? defaultAppRulesSettings();
  } catch {
    return defaultAppRulesSettings();
  }
}

let state: AppRulesSettings = load();
let lastSeenApp: DesktopActiveApp | null = null;
let watchDemandCount = 0;
const subs = new Set<() => void>();
const appSubs = new Set<() => void>();
const demandSubs = new Set<() => void>();
const manualOverrideListeners = new Set<() => void>();

function set(next: AppRulesSettings) {
  state = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* storage unavailable: keep in memory */
  }
  subs.forEach((f) => f());
}

export const appRulesStore = {
  get: (): AppRulesSettings => state,
  settings: (): AppRulesSettings => structuredClone(state),
  subscribe(f: () => void) {
    subs.add(f);
    return () => subs.delete(f);
  },
  setEnabled(enabled: boolean) {
    set({ ...state, enabled });
  },
  setDwellMs(dwellMs: number) {
    const clamped = Math.min(MAX_DWELL_MS, Math.max(MIN_DWELL_MS, Math.round(dwellMs)));
    set({ ...state, dwellMs: clamped });
  },
  upsertRule(rule: AppRule): boolean {
    const exists = state.rules.some((r) => r.id === rule.id);
    if (!exists && state.rules.length >= MAX_APP_RULES) return false;
    const rules = exists ? state.rules.map((r) => (r.id === rule.id ? rule : r)) : [...state.rules, rule];
    set({ ...state, rules });
    return true;
  },
  removeRule(id: string) {
    set({ ...state, rules: state.rules.filter((r) => r.id !== id) });
  },
  restoreSettings(next: AppRulesSettings | undefined) {
    if (next) set(structuredClone(next));
  },
  getLastSeenApp: (): DesktopActiveApp | null => lastSeenApp,
  setLastSeenApp(app: DesktopActiveApp | null) {
    if (lastSeenApp?.process === app?.process && lastSeenApp?.title === app?.title) return;
    lastSeenApp = app;
    appSubs.forEach((f) => f());
  },
  subscribeLastSeenApp(f: () => void) {
    appSubs.add(f);
    return () => appSubs.delete(f);
  },
  getWatchDemand: (): boolean => watchDemandCount > 0,
  subscribeWatchDemand(f: () => void) {
    demandSubs.add(f);
    return () => demandSubs.delete(f);
  },
  requestWatchDemand() {
    watchDemandCount++;
    if (watchDemandCount === 1) demandSubs.forEach((f) => f());
    return () => {
      watchDemandCount = Math.max(0, watchDemandCount - 1);
      if (watchDemandCount === 0) demandSubs.forEach((f) => f());
    };
  },
  /** Called by UI/tray when the user manually changes Game mode or applies a profile. */
  notifyManualOverride() {
    manualOverrideListeners.forEach((f) => f());
  },
  onManualOverride(f: () => void) {
    manualOverrideListeners.add(f);
    return () => {
      manualOverrideListeners.delete(f);
    };
  },
};

export function useAppRules(): AppRulesSettings {
  return useSyncExternalStore(appRulesStore.subscribe, appRulesStore.get);
}

export function useLastSeenApp(): DesktopActiveApp | null {
  return useSyncExternalStore(appRulesStore.subscribeLastSeenApp, appRulesStore.getLastSeenApp);
}

export function useWatchDemand(): boolean {
  return useSyncExternalStore(appRulesStore.subscribeWatchDemand, appRulesStore.getWatchDemand);
}
