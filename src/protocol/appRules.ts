/**
 * Pure per-app switching rules, debounce/restore state machine, and HID device priority scoring (feature 09).
 * Zero browser/Electron dependencies so everything here is deterministically unit-tested in Vitest.
 */

export type HidPreference = 'auto' | 'usb' | 'receiver' | 'bluetooth';

export interface HidCandidate {
  deviceId: string;
  vendorId?: number;
  productId?: number;
  usagePage?: number;
  collections?: { usagePage?: number }[];
}

export const MK75_WIRED_VID = 0x258a;
export const MK75_WIRED_PID = 0x010c;
export const MK75_WIRELESS_VID = 0x3554;
export const MK75_RECEIVER_PID = 0xfa09;
export const MK75_BLUETOOTH_PID = 0xfa07;

function hasUsagePage(d: HidCandidate, page: number): boolean {
  if (d.usagePage === page) return true;
  return Array.isArray(d.collections) && d.collections.some((c) => c?.usagePage === page);
}

/** Classify a candidate HID device into a transport kind (or 'other'). */
export function hidTransportKind(d: HidCandidate): Exclude<HidPreference, 'auto'> | 'other' {
  if (d.vendorId === MK75_WIRED_VID && d.productId === MK75_WIRED_PID) return 'usb';
  if (d.vendorId === MK75_WIRELESS_VID && d.productId === MK75_RECEIVER_PID) return 'receiver';
  if (d.vendorId === MK75_WIRELESS_VID && d.productId === MK75_BLUETOOTH_PID) return 'bluetooth';
  return 'other';
}

/**
 * Score a WebHID / Electron `select-hid-device` candidate. Higher score wins.
 * Default ('auto') prefers wired 258A:010C (usagePage 0xFF00 first) > 2.4 GHz 3554:FA09 > Bluetooth 3554:FA07.
 * Passing an explicit `preferred` transport boosts that transport above others while still falling back if absent.
 */
export function scoreHidDevice(d: HidCandidate, preferred: HidPreference = 'auto'): number {
  const kind = hidTransportKind(d);
  let score =
    kind === 'usb' ? 300 : kind === 'receiver' ? 200 : kind === 'bluetooth' ? 100 : 10;

  if (preferred !== 'auto' && kind === preferred) {
    score += 1000;
  }

  // Prefer the vendor configuration interface over standard keyboard/mouse interfaces on the same USB/RF device.
  if (kind === 'usb') {
    if (hasUsagePage(d, 0xff00)) score += 50;
    else if (hasUsagePage(d, 0xff02)) score += 20;
  } else if (kind === 'receiver' || kind === 'bluetooth') {
    if (hasUsagePage(d, 0xff02)) score += 50;
    else if (hasUsagePage(d, 0xff00)) score += 30;
  }

  return score;
}

/** Pick the highest-scoring HID candidate (preserving original order on ties). */
export function pickBestHidDevice<T extends HidCandidate>(devices: readonly T[], preferred: HidPreference = 'auto'): T | undefined {
  let best: T | undefined;
  let bestScore = -Infinity;
  for (const d of devices) {
    const s = scoreHidDevice(d, preferred);
    if (s > bestScore) {
      bestScore = s;
      best = d;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------------------------------------------
// Per-app automatic Profile / Game mode switching rules & dwell state machine

export type AppRuleTarget =
  | { kind: 'gameMode'; setupId: string }
  | { kind: 'profile'; profileId: string };

export interface AppRule {
  id: string;
  /** Executable / process name, e.g. "valorant-win64-shipping.exe" or "code.exe". */
  process: string;
  target: AppRuleTarget;
  /** When true, switching to an unmapped app restores the previous state after the dwell delay. */
  restoreOnBlur: boolean;
  enabled: boolean;
}

export interface AppRulesSettings {
  v: 1;
  enabled: boolean;
  dwellMs: number;
  rules: AppRule[];
}

export const DEFAULT_DWELL_MS = 2000;
export const MIN_DWELL_MS = 500;
export const MAX_DWELL_MS = 10_000;
export const MAX_APP_RULES = 32;

export function defaultAppRulesSettings(): AppRulesSettings {
  return { v: 1, enabled: true, dwellMs: DEFAULT_DWELL_MS, rules: [] };
}

/** Normalize a process path or name to a lowercase executable basename without `.exe` for case-insensitive matching. */
export function normalizeProcessName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
  return base.toLowerCase().replace(/\.exe$/i, '');
}

/** Return the first enabled rule matching `processName` (case-insensitive, `.exe`-optional). */
export function matchAppRule(rules: readonly AppRule[], processName: string): AppRule | null {
  const norm = normalizeProcessName(processName);
  if (!norm) return null;
  for (const r of rules) {
    if (!r.enabled) continue;
    if (normalizeProcessName(r.process) === norm) return r;
  }
  return null;
}

/** Validate serialized per-app rules from localStorage or a backup file. Returns undefined if malformed. */
export function parseAppRules(v: unknown): AppRulesSettings | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (o.v !== 1) return undefined;
  if (typeof o.enabled !== 'boolean') return undefined;
  const dwellMs =
    typeof o.dwellMs === 'number' && Number.isFinite(o.dwellMs)
      ? Math.min(MAX_DWELL_MS, Math.max(MIN_DWELL_MS, Math.round(o.dwellMs)))
      : DEFAULT_DWELL_MS;
  if (!Array.isArray(o.rules) || o.rules.length > MAX_APP_RULES) return undefined;
  const rules: AppRule[] = [];
  const seen = new Set<string>();
  for (const item of o.rules) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined;
    const r = item as Record<string, unknown>;
    if (typeof r.id !== 'string' || !r.id.trim() || seen.has(r.id)) return undefined;
    if (typeof r.process !== 'string' || !normalizeProcessName(r.process)) return undefined;
    if (typeof r.restoreOnBlur !== 'boolean' || typeof r.enabled !== 'boolean') return undefined;
    const t = r.target as Record<string, unknown> | undefined;
    if (!t || typeof t !== 'object') return undefined;
    let target: AppRuleTarget;
    if (t.kind === 'gameMode' && typeof t.setupId === 'string' && t.setupId.trim()) {
      target = { kind: 'gameMode', setupId: t.setupId };
    } else if (t.kind === 'profile' && typeof t.profileId === 'string' && t.profileId.trim()) {
      target = { kind: 'profile', profileId: t.profileId };
    } else {
      return undefined;
    }
    seen.add(r.id);
    rules.push({
      id: r.id,
      process: r.process.trim(),
      target,
      restoreOnBlur: r.restoreOnBlur,
      enabled: r.enabled,
    });
  }
  return { v: 1, enabled: o.enabled, dwellMs, rules };
}

export interface ActiveAppInfo {
  process: string;
  title?: string;
}

export type AppSwitchAction =
  | { type: 'apply'; rule: AppRule; previousRule: AppRule | null }
  | { type: 'restore'; fromRule: AppRule };

export interface AppSwitchMachine {
  /**
   * Feed the currently focused app at timestamp `nowMs`.
   * Returns an action only when a candidate state has remained stable for at least `settings.dwellMs`.
   */
  observe(app: ActiveAppInfo | null, settings: AppRulesSettings, nowMs: number): AppSwitchAction | null;
  /** Remaining ms before the pending transition would fire, or null if nothing is pending. */
  pendingDelayMs(settings: AppRulesSettings, nowMs: number): number | null;
  /** Call when the user manually toggles Game mode or applies a profile so auto-switching respects their override. */
  notifyManualOverride(): void;
  /** Current auto-applied rule (null if none or manually overridden). */
  activeRule(): AppRule | null;
  /** Clear all state (e.g. on disconnect). */
  reset(): void;
}

function ruleSignature(r: AppRule | null): string {
  if (!r) return 'none';
  return r.target.kind === 'gameMode'
    ? `rule:${r.id}:gm:${r.target.setupId}:${r.restoreOnBlur ? 1 : 0}`
    : `rule:${r.id}:pf:${r.target.profileId}:${r.restoreOnBlur ? 1 : 0}`;
}

/**
 * Pure dwell + restore state machine for per-app switching:
 * - Ignores brief focus changes / alt-tabs shorter than `settings.dwellMs` (default 2 s).
 * - Switches once the focused app stays matched for `dwellMs`.
 * - Restores the previous state after `dwellMs` on blur when `active.restoreOnBlur` is true.
 * - Respects manual overrides until the user dwells in a different mapped app.
 */
export function createAppSwitchMachine(): AppSwitchMachine {
  let applied: AppRule | null = null;
  /** If the user manually overrode while `suppressedRuleId` was focused, don't re-apply or auto-restore it. */
  let suppressedRuleId: string | null = null;
  let pendingKey: string | null = null;
  let pendingRule: AppRule | null = null;
  let pendingSince = 0;

  function clearPending() {
    pendingKey = null;
    pendingRule = null;
    pendingSince = 0;
  }

  return {
    observe(app, settings, nowMs) {
      if (!settings.enabled) {
        clearPending();
        return null;
      }

      const matched = app ? matchAppRule(settings.rules, app.process) : null;

      // If the user manually overrode while this exact rule was active, keep respecting the override
      // while this rule stays matched; leaving to an unmapped app or another mapped app clears the suppression.
      if (suppressedRuleId !== null) {
        if (matched?.id === suppressedRuleId) {
          clearPending();
          return null;
        }
        // Only clear suppression once the user has left the overridden app (or switched to another mapped app).
        if (matched === null) {
          suppressedRuleId = null;
          clearPending();
          return null;
        }
      }

      const desiredKey = matched ? ruleSignature(matched) : 'none';
      const currentKey = ruleSignature(applied);

      // Already in the desired state, or focused an unmapped app when the active rule has restoreOnBlur=false.
      if (desiredKey === currentKey || (!matched && applied && !applied.restoreOnBlur)) {
        clearPending();
        return null;
      }

      if (pendingKey !== desiredKey) {
        pendingKey = desiredKey;
        pendingRule = matched;
        pendingSince = nowMs;
        return null;
      }

      const dwell = Math.max(0, settings.dwellMs);
      if (nowMs - pendingSince < dwell) {
        return null;
      }

      // Dwell satisfied -> commit transition.
      const nextRule = pendingRule;
      const prevRule = applied;
      clearPending();
      suppressedRuleId = null;

      if (nextRule) {
        applied = nextRule;
        return { type: 'apply', rule: nextRule, previousRule: prevRule };
      }

      if (prevRule && prevRule.restoreOnBlur) {
        applied = null;
        return { type: 'restore', fromRule: prevRule };
      }

      return null;
    },

    pendingDelayMs(settings, nowMs) {
      if (pendingKey === null) return null;
      return Math.max(0, settings.dwellMs - (nowMs - pendingSince));
    },

    notifyManualOverride() {
      suppressedRuleId = applied?.id ?? pendingRule?.id ?? null;
      applied = null;
      clearPending();
    },

    activeRule() {
      return applied;
    },

    reset() {
      applied = null;
      suppressedRuleId = null;
      clearPending();
    },
  };
}
