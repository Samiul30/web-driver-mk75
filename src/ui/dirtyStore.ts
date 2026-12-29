/**
 * Lightweight unsaved-changes guard across tabs and page unload (feature 06).
 * Active tabs register whether they hold unsaved edits via `useDirtyGuard(tab, dirty)`.
 */
import { useEffect, useSyncExternalStore } from 'react';

export interface PendingNav {
  from: string;
  to: string;
  proceed: () => void;
}

export interface DirtyState {
  dirtyTab: string | null;
  pending: PendingNav | null;
}

export function createDirtyStore() {
  let state: DirtyState = { dirtyTab: null, pending: null };
  let unloadBypassed = false;
  const subs = new Set<() => void>();
  const emit = () => subs.forEach((f) => f());

  return {
    get: (): DirtyState => state,
    subscribe(f: () => void) {
      subs.add(f);
      return () => subs.delete(f);
    },
    setDirty(tab: string, dirty: boolean) {
      const nextTab = dirty ? tab : state.dirtyTab === tab ? null : state.dirtyTab;
      if (nextTab === state.dirtyTab && (!nextTab ? state.pending === null : true)) return;
      state = { dirtyTab: nextTab, pending: nextTab ? state.pending : null };
      emit();
    },
    clear() {
      if (!state.dirtyTab && !state.pending) return;
      state = { dirtyTab: null, pending: null };
      emit();
    },
    isDirty: () => state.dirtyTab !== null,
    isUnloadBypassed: () => unloadBypassed,
    /** Bypass the beforeunload prompt (e.g. during intentional PWA reload). */
    bypassUnload() {
      unloadBypassed = true;
    },
    /** Navigate immediately when clean, or park the target for user confirmation when dirty. */
    requestNavigation(to: string, proceed: () => void): boolean {
      if (!state.dirtyTab || state.dirtyTab === to) {
        if (state.pending) {
          state = { ...state, pending: null };
          emit();
        }
        proceed();
        return true;
      }
      state = { ...state, pending: { from: state.dirtyTab, to, proceed } };
      emit();
      return false;
    },
    confirmNavigation() {
      const p = state.pending;
      state = { dirtyTab: null, pending: null };
      emit();
      p?.proceed();
    },
    cancelNavigation() {
      if (!state.pending) return;
      state = { ...state, pending: null };
      emit();
    },
  };
}

export const dirtyStore = createDirtyStore();

export function useDirtyState(): DirtyState {
  return useSyncExternalStore(dirtyStore.subscribe, dirtyStore.get);
}

/** Register whether the mounted tab currently holds unsaved changes; clears automatically on unmount. */
export function useDirtyGuard(tab: string, dirty: boolean) {
  useEffect(() => {
    dirtyStore.setDirty(tab, dirty);
    return () => dirtyStore.setDirty(tab, false);
  }, [tab, dirty]);
}
