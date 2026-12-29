/**
 * Named key-mapping profiles kept in this browser. Each holds a base-layer key matrix, its macro
 * assignments (plus copies of referenced macros so profiles stay portable without clobbering unrelated
 * macros in the library), and optionally an Fn layer. Switching profiles writes only key mapping blocks
 * to the keyboard, leaving lighting, palette, per-key colours and side lights untouched.
 */
import { useSyncExternalStore } from 'react';
import { MK75_KEYS } from '../device/mk75Layout';
import type { DeviceCaps, Mk75Device } from '../protocol/device';
import { getKeyCode } from '../protocol/keycodes';
import type { Macro, MacroAssignment } from '../protocol/macro';
import { PAGE_LEN } from '../protocol/mk75';
import { factoryKeyCode } from '../protocol/preset';
import { isMacroState, macroStore } from './macroStore';
import { fromHex, toHex } from './profileStore';
import { macroPagesUnchanged, rememberMacroPages, withMacroCodes } from './saveKeys';
import type { DeviceSnapshot } from './useDevice';

const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
const FN_INDEX = MK75_KEYS.find((k) => k.vk === 0xfa)?.index;

export interface KeymapProfile {
  id: string;
  name: string;
  created: string;
  updated: string;
  /** Hex, 1024 B base-layer key matrix (wired view). */
  keyMatrix: string;
  /** Optional hex, 1024 B Fn layer (layout-B boards, only stored when captured). */
  fnLayer?: string;
  /** Macro assignments for this keymap + copies of the macros referenced by those assignments. */
  macros: { macros: Macro[]; assignments: Record<number, MacroAssignment> };
}

interface State {
  profiles: KeymapProfile[];
  activeId: string | null;
}

const KEY = 'mk75.keymapProfiles.v1';
const empty: State = { profiles: [], activeId: null };

function load(): State {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || 'null');
    return v && Array.isArray(v.profiles) ? v : empty;
  } catch {
    return empty;
  }
}

let state: State = load();
const subs = new Set<() => void>();

function set(next: State) {
  state = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* storage full/unavailable: keep in memory */
  }
  subs.forEach((f) => f());
}

export const keymapProfileStore = {
  get: () => state,
  subscribe(f: () => void) {
    subs.add(f);
    return () => subs.delete(f);
  },
  upsert(p: KeymapProfile) {
    const exists = state.profiles.some((x) => x.id === p.id);
    set({ ...state, profiles: exists ? state.profiles.map((x) => (x.id === p.id ? p : x)) : [...state.profiles, p] });
  },
  remove(id: string) {
    set({ profiles: state.profiles.filter((p) => p.id !== id), activeId: state.activeId === id ? null : state.activeId });
  },
  setActive(id: string | null) {
    set({ ...state, activeId: id });
  },
  replaceAll(profiles: KeymapProfile[]) {
    set({ profiles, activeId: null });
  },
};

export function useKeymapProfiles() {
  return useSyncExternalStore(keymapProfileStore.subscribe, keymapProfileStore.get);
}

/** Validate an imported or backup keymap profile object. Throws on anything malformed. */
export function validateKeymapProfile(p: unknown): KeymapProfile {
  const o = p as Partial<KeymapProfile>;
  if (!o || typeof o !== 'object') throw new Error('Not a keymap profile');
  if (typeof o.name !== 'string' || !o.name.trim()) throw new Error('Keymap profile has no name');
  if (typeof o.keyMatrix !== 'string' || fromHex(o.keyMatrix).length !== PAGE_LEN) {
    throw new Error(`Keymap profile "${o.name}": bad key matrix`);
  }
  let fnLayer: string | undefined;
  if (o.fnLayer !== undefined) {
    if (typeof o.fnLayer !== 'string' || fromHex(o.fnLayer).length !== PAGE_LEN) {
      throw new Error(`Keymap profile "${o.name}": bad Fn layer`);
    }
    fnLayer = o.fnLayer;
  }
  const now = new Date().toISOString();
  return {
    id: typeof o.id === 'string' && o.id.trim() ? o.id : Math.random().toString(36).slice(2, 10),
    name: o.name.trim(),
    created: typeof o.created === 'string' ? o.created : now,
    updated: typeof o.updated === 'string' ? o.updated : now,
    keyMatrix: o.keyMatrix,
    ...(fnLayer ? { fnLayer } : {}),
    macros: isMacroState(o.macros) ? structuredClone(o.macros) : { macros: [], assignments: {} },
  };
}

/** Capture a keymap profile from a base matrix (+ optional Fn layer and current macro assignments). */
export function captureKeymapProfile(
  name: string,
  matrix: Uint8Array,
  id?: string,
  created?: string,
  fnLayer?: Uint8Array | null,
  macroState: ReturnType<typeof macroStore.get> = macroStore.get(),
): KeymapProfile {
  const now = new Date().toISOString();
  const referencedIds = new Set(Object.values(macroState.assignments).map((a) => a.macroId));
  const referencedMacros = macroState.macros.filter((m) => referencedIds.has(m.id));
  return {
    id: id ?? Math.random().toString(36).slice(2, 10),
    name: name.trim(),
    created: created ?? now,
    updated: now,
    keyMatrix: toHex(matrix),
    ...(fnLayer ? { fnLayer: toHex(fnLayer) } : {}),
    macros: structuredClone({ macros: referencedMacros, assignments: macroState.assignments }),
  };
}

/**
 * Merge a keymap profile's macro assignments onto the browser's current macro library:
 * keeps all existing macros, adds back any referenced macro missing from the library, and adopts the profile's assignments.
 */
export function mergeMacrosForKeymap(
  profileMacros: KeymapProfile['macros'],
  current: ReturnType<typeof macroStore.get> = macroStore.get(),
): ReturnType<typeof macroStore.get> {
  const existingIds = new Set(current.macros.map((m) => m.id));
  const referencedIds = new Set(Object.values(profileMacros.assignments).map((a) => a.macroId));
  const missing = profileMacros.macros.filter((m) => referencedIds.has(m.id) && !existingIds.has(m.id));
  return {
    macros: [...current.macros, ...structuredClone(missing)],
    assignments: structuredClone(profileMacros.assignments),
  };
}

/** Compute the key matrix and macro plan that applying a keymap profile will write. */
export function keymapProfileMatrix(
  p: KeymapProfile,
  macros: DeviceCaps['macros'],
  currentMatrix: Uint8Array,
  currentMacros: ReturnType<typeof macroStore.get> = macroStore.get(),
) {
  const merged = mergeMacrosForKeymap(p.macros, currentMacros);
  return { ...withMacroCodes(fromHex(p.keyMatrix), macros, currentMatrix, merged), merged };
}

/** Count how many keys in a base matrix differ from factory US QWERTY defaults. */
export function countRemappedKeys(matrix: Uint8Array): number {
  let n = 0;
  for (const k of MK75_KEYS) {
    if (k.index === FN_INDEX) continue;
    const def = factoryKeyCode(k.index);
    if (def !== undefined && getKeyCode(matrix, k.index) !== def) n++;
  }
  return n;
}

export interface ApplyKeymapResult {
  snap: DeviceSnapshot;
  fnLayer?: Uint8Array;
  wrote: string[];
  skipped: string[];
}

/**
 * Apply a keymap profile to the keyboard: validates key matrix compatibility before any mutation or write,
 * writes only changed keymap blocks (macros → key mapping → optional Fn layer), and leaves lighting untouched.
 */
export async function applyKeymapProfile(
  dev: Mk75Device,
  snap: DeviceSnapshot,
  p: KeymapProfile,
  step?: (label: string) => void,
): Promise<ApplyKeymapResult> {
  const wrote: string[] = [];
  const skipped: string[] = [];
  const { matrix, plan, merged } = keymapProfileMatrix(p, dev.caps.macros, snap.matrix);

  // Validate compatibility before mutating browser stores or sending any HID write.
  await dev.checkKeyMatrix?.(matrix);

  // 1. Macro pages (when supported and changed).
  if (plan.pages.length) {
    if (!dev.caps.macros) skipped.push('macros (not supported on this receiver type)');
    else if (eq(matrix, snap.matrix) && macroPagesUnchanged(plan.pages)) {
      /* same macros already written from this browser */
    } else {
      step?.('Macros');
      await dev.writeMacroPages(plan.pages);
      rememberMacroPages(plan.pages);
      wrote.push('macros');
    }
  } else if (!dev.caps.macros && Object.keys(p.macros.assignments).length > 0) {
    skipped.push('macros (not supported on this receiver type)');
  }

  // 2. Key matrix.
  if (!eq(matrix, snap.matrix)) {
    step?.('Key mapping');
    await dev.writeKeyMatrix(matrix);
    wrote.push('key mapping');
  }

  // 3. Optional Fn layer (only when the profile includes one).
  let fnBack: Uint8Array | undefined;
  if (p.fnLayer) {
    if (!dev.readFnLayer || !dev.writeFnLayer) {
      skipped.push('Fn layer (not supported on this connection)');
    } else {
      const wantFn = fromHex(p.fnLayer);
      const curFn = await dev.readFnLayer();
      if (!eq(wantFn, curFn)) {
        step?.('Fn layer');
        await dev.writeFnLayer(wantFn);
        wrote.push('Fn layer');
        fnBack = await dev.readFnLayer();
      } else {
        fnBack = curFn;
      }
    }
  }

  // Sync browser macro assignments after device writes succeed (when macros are supported on this connection).
  if (dev.caps.macros) macroStore.replaceAll(merged);

  step?.('Reading back');
  const backMatrix = wrote.includes('key mapping') ? await dev.readKeyMatrix() : snap.matrix;
  return { snap: { ...snap, matrix: backMatrix }, fnLayer: fnBack, wrote, skipped };
}
