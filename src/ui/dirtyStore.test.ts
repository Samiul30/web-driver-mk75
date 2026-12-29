import { describe, expect, it, vi } from 'vitest';
import { createDirtyStore } from './dirtyStore';

describe('dirtyStore (unsaved-changes guard, feature 06)', () => {
  it('switches immediately when clean and prompts when dirty', () => {
    const store = createDirtyStore();
    const goLighting = vi.fn();
    expect(store.requestNavigation('Lighting', goLighting)).toBe(true);
    expect(goLighting).toHaveBeenCalledTimes(1);
    expect(store.get().pending).toBeNull();

    // Mark Key mapping dirty -> switching to Lighting parks pending instead of calling proceed.
    store.setDirty('Key mapping', true);
    expect(store.isDirty()).toBe(true);
    const go2 = vi.fn();
    expect(store.requestNavigation('Lighting', go2)).toBe(false);
    expect(go2).not.toHaveBeenCalled();
    expect(store.get().pending).toMatchObject({ from: 'Key mapping', to: 'Lighting' });

    // Cancel keeps dirty state and does not navigate.
    store.cancelNavigation();
    expect(store.get().pending).toBeNull();
    expect(store.isDirty()).toBe(true);

    // Re-request and confirm discards dirty state and runs proceed.
    store.requestNavigation('Lighting', go2);
    store.confirmNavigation();
    expect(go2).toHaveBeenCalledTimes(1);
    expect(store.isDirty()).toBe(false);
    expect(store.get().pending).toBeNull();
  });

  it('allows navigating to the same tab without prompting and supports bypassUnload for PWA updates', () => {
    const store = createDirtyStore();
    store.setDirty('Macros', true);
    const same = vi.fn();
    expect(store.requestNavigation('Macros', same)).toBe(true);
    expect(same).toHaveBeenCalledTimes(1);

    expect(store.isUnloadBypassed()).toBe(false);
    store.bypassUnload();
    expect(store.isUnloadBypassed()).toBe(true);
  });
});
