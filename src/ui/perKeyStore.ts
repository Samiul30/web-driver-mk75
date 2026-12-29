/** Per-key "Self-define" colours, kept in this browser (the keyboard has no read-back for them). */
import type { RGB } from '../protocol/lighting';

const KEY = 'mk75.perkey.v1';
let mem: Record<number, RGB> = {};

export function loadPerKey(): Record<number, RGB> {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw !== null) {
      mem = JSON.parse(raw);
      return structuredClone(mem);
    }
  } catch {
    /* storage unavailable */
  }
  return structuredClone(mem);
}

export function savePerKey(v: Record<number, RGB>) {
  mem = structuredClone(v);
  try {
    localStorage.setItem(KEY, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
}

export const perKeyMap = (v: Record<number, RGB>) => new Map<number, RGB>(Object.entries(v).map(([k, c]) => [Number(k), c]));
