import { useEffect, useMemo, useRef, useState } from 'react';
import { MK75_KEYS } from '../device/mk75Layout';
import {
  actionFromKeyboardEvent,
  CONSUMER_KEYS,
  decodeAction,
  describeAction,
  encodeAction,
  getKeyCode,
  HID_KEYS,
  HID_MODIFIERS,
  LAYOUT_B_MOUSE_BUTTONS,
  MOD,
  MOUSE_BUTTONS,
  setKeyCode,
  SHORTCUTS,
  type KeyAction,
} from '../protocol/keycodes';
import { vkToHid } from '../protocol/vk';
import { LAYOUTS, layoutActions, type LayoutTweaks } from '../protocol/layouts';
import type { MacroAssignment } from '../protocol/macro';
import { Keyboard } from './Keyboard';
import { useDirtyGuard } from './dirtyStore';
import { REPEAT_LABELS, STORE_REPEAT_LABELS } from './MacrosTab';
import { useGameModeStatus } from './gameModeStore';
import {
  applyKeymapProfile,
  captureKeymapProfile,
  countRemappedKeys,
  keymapProfileMatrix,
  keymapProfileStore,
  useKeymapProfiles,
  validateKeymapProfile,
  type KeymapProfile,
} from './keymapProfileStore';
import { macroStore, useMacros } from './macroStore';
import { fromHex, toHex } from './profileStore';
import { saveKeysAndMacros, withMacroCodes } from './saveKeys';
import type { DeviceApi } from './useDevice';

const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

function downloadJson(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'keymap';

function defaultAction(index: number): KeyAction | null {
  const k = MK75_KEYS.find((x) => x.index === index);
  if (!k || k.vk === 0xfa) return null; // Fn key: firmware-handled, never remap
  const hid = vkToHid(k.vk);
  return hid === undefined ? null : { kind: 'key', usage: hid, mods: 0 };
}

const FN_INDEX = MK75_KEYS.find((k) => k.vk === 0xfa)?.index;
/** The Fn and Tap/Hold layers as this browser first read them, for one-click Restore. */
const FN_FIRST = 'mk75.fnlayer.first';
const TAP_FIRST = 'mk75.taplayer.first';
const loadFirst = (key: string) => {
  try {
    const h = localStorage.getItem(key);
    return h ? fromHex(h) : null;
  } catch {
    return null;
  }
};
/** Layout-B firmware cells (07 device function, 0D Fn): the adapter refuses to overwrite them. */
const isLocked = (code: number) => decodeAction(code).kind === 'raw' && [0x07, 0x0d].includes(code & 0xff);

export function KeymapTab({ api }: { api: DeviceApi }) {
  const { snap, dev } = api;
  const [matrix, setMatrix] = useState<Uint8Array | null>(snap?.matrix ?? null);
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [knobOpen, setKnobOpen] = useState(false);
  const [knobMode, setKnobMode] = useState<number | null>(null);
  const [capture, setCapture] = useState(false);
  const [mods, setMods] = useState(0);
  const [keySel, setKeySel] = useState('');
  const macros = useMacros();
  const { profiles: keymapProfiles, activeId: activeKeymapId } = useKeymapProfiles();
  const gm = useGameModeStatus(api);
  const [macroSel, setMacroSel] = useState('');
  const [macroMode, setMacroMode] = useState<number>(1);
  // Draft macro assignments: never mutate macroStore until Save to keyboard succeeds (feature 05).
  const [draftAssignments, setDraftAssignments] = useState<Record<number, MacroAssignment>>(() => ({ ...macroStore.get().assignments }));
  const [profileName, setProfileName] = useState('');
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const importFile = useRef<HTMLInputElement>(null);
  const [layoutId, setLayoutId] = useState('qwerty');
  const [tweaks, setTweaks] = useState<LayoutTweaks>({});
  const [layer, setLayer] = useState<0 | 1 | 3>(0);
  const [fnBase, setFnBase] = useState<Uint8Array | null>(null);
  const [tapBase, setTapBase] = useState<Uint8Array | null>(null);
  const [tapThreshold, setTapThreshold] = useState<number | null>(null);
  const [tapThresholdSaved, setTapThresholdSaved] = useState<number | null>(null);
  const base = layer === 1 ? fnBase : layer === 3 ? tapBase : (snap?.matrix ?? null);

  useEffect(() => {
    setMatrix(base);
    if (layer === 0) setDraftAssignments({ ...macroStore.get().assignments });
  }, [base, layer]);

  const draftMacroState = useMemo(() => ({ macros: macros.macros, assignments: draftAssignments }), [macros.macros, draftAssignments]);

  const changed = useMemo(() => {
    if (!base || !matrix) return new Set<number>();
    const set = new Set(MK75_KEYS.filter((k) => getKeyCode(base, k.index) !== getKeyCode(matrix, k.index)).map((k) => k.index));
    if (layer === 0) {
      for (const k of MK75_KEYS) {
        const a = draftAssignments[k.index];
        const b = macros.assignments[k.index];
        if (a?.macroId !== b?.macroId || a?.mode !== b?.mode) set.add(k.index);
      }
    }
    return set;
  }, [base, matrix, layer, draftAssignments, macros.assignments]);

  useDirtyGuard('Key mapping', changed.size > 0);

  const assignRef = useRef<(a: KeyAction) => void>(() => {});

  useEffect(() => {
    if (!capture) return;
    let done = false;
    const isMod = (code: string) => HID_MODIFIERS.some((m) => m.code === code);
    const finish = (a: KeyAction | null) => {
      done = true;
      if (a) assignRef.current(a);
      setCapture(false);
    };
    // Modifiers held with a main key form a combo; a modifier pressed and released alone is assigned by itself.
    const onDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (done || isMod(e.code)) return;
      finish(actionFromKeyboardEvent(e));
    };
    const onUp = (e: KeyboardEvent) => {
      if (done || !isMod(e.code)) return;
      e.preventDefault();
      finish(actionFromKeyboardEvent({ code: e.code, ctrlKey: false, shiftKey: false, altKey: false, metaKey: false }));
    };
    window.addEventListener('keydown', onDown, true);
    window.addEventListener('keyup', onUp, true);
    return () => {
      window.removeEventListener('keydown', onDown, true);
      window.removeEventListener('keyup', onUp, true);
    };
  }, [capture]);

  if (!snap || !dev || !matrix) return null;
  const index = [...sel][0];
  const key = MK75_KEYS.find((k) => k.index === index);
  const current = index !== undefined ? decodeAction(getKeyCode(matrix, index)) : null;
  const isFn = index === FN_INDEX || (index !== undefined && isLocked(getKeyCode(matrix, index)));

  function assign(a: KeyAction) {
    if (index === undefined || isFn || !matrix || !dev || !snap) return;
    const m = setKeyCode(matrix, index, encodeAction(a));
    if (layer !== 0) return setMatrix(m); // macro assignments belong to the base layer
    let nextDraft = draftAssignments;
    if (draftAssignments[index]) {
      nextDraft = { ...draftAssignments };
      delete nextDraft[index];
      setDraftAssignments(nextDraft);
    }
    setMatrix(withMacroCodes(m, dev.caps.macros, snap.matrix, { macros: macros.macros, assignments: nextDraft }).matrix);
  }
  assignRef.current = assign;

  function assignMacro() {
    if (index === undefined || isFn || !matrix || !dev || !snap || !macroSel) return;
    const nextDraft: Record<number, MacroAssignment> = { ...draftAssignments, [index]: { macroId: macroSel, mode: macroMode as 1 | 2 | 4 } };
    setDraftAssignments(nextDraft);
    setMatrix(withMacroCodes(matrix, dev.caps.macros, snap.matrix, { macros: macros.macros, assignments: nextDraft }).matrix);
  }

  const macroName = (keyIndex: number) => {
    const a = draftAssignments[keyIndex];
    return a ? macros.macros.find((m) => m.id === a.macroId)?.name : undefined;
  };
  const describe = (keyIndex: number) => {
    const a = decodeAction(getKeyCode(matrix, keyIndex));
    if (a.kind === 'macro') return macroName(keyIndex) ?? `Macro (set elsewhere)`;
    return describeAction(a);
  };
  const foreignMacros =
    layer !== 0 ? [] : MK75_KEYS.filter((k) => decodeAction(getKeyCode(matrix, k.index)).kind === 'macro' && !draftAssignments[k.index]);

  const save = () =>
    layer === 1
      ? api.run('Saving Fn layer', async () => {
          await dev.writeFnLayer!(matrix);
          setFnBase(await dev.readFnLayer!());
          api.push({ dir: 'info', text: `Fn layer saved (${changed.size} key${changed.size > 1 ? 's' : ''})` });
        })
      : layer === 3
        ? api.run('Saving Tap/Hold layer', async () => {
            await dev.writeTapLayer!(matrix);
            setTapBase(await dev.readTapLayer!());
            api.push({ dir: 'info', text: `Tap/Hold layer saved (${changed.size} key${changed.size > 1 ? 's' : ''})` });
          })
        : api.run('Saving key mapping', async () => {
            await saveKeysAndMacros(api, matrix, draftAssignments);
            setDraftAssignments({ ...macroStore.get().assignments });
          });

  const profileDiffers = (p: KeymapProfile): boolean => {
    try {
      if (!eq(keymapProfileMatrix(p, dev.caps.macros, snap.matrix, macros).matrix, snap.matrix)) return true;
    } catch {
      return true;
    }
    if (p.fnLayer && fnBase && !eq(fromHex(p.fnLayer), fnBase)) return true;
    return false;
  };

  const currentBaseMatrix = layer === 0 ? matrix : snap.matrix;
  const currentFnLayer = layer === 1 ? matrix : fnBase;

  const saveNewProfile = () => {
    const n = profileName.trim() || `Keymap ${keymapProfiles.length + 1}`;
    const p = captureKeymapProfile(n, currentBaseMatrix, undefined, undefined, currentFnLayer, draftMacroState);
    keymapProfileStore.upsert(p);
    if (!profileDiffers(p)) keymapProfileStore.setActive(p.id);
    setProfileName('');
    api.push({ dir: 'info', text: `Saved keymap profile "${n}"` });
  };

  const updateProfile = (p: KeymapProfile) => {
    const updated = captureKeymapProfile(p.name, currentBaseMatrix, p.id, p.created, currentFnLayer ?? (p.fnLayer ? fromHex(p.fnLayer) : null), draftMacroState);
    keymapProfileStore.upsert(updated);
    if (!profileDiffers(updated)) keymapProfileStore.setActive(updated.id);
    api.push({ dir: 'info', text: `Updated keymap profile "${p.name}"` });
  };

  const switchProfile = (p: KeymapProfile) => {
    if (changed.size > 0 && !confirm(`Discard ${changed.size} unsaved key mapping change${changed.size > 1 ? 's' : ''} and switch to "${p.name}"?`)) {
      return;
    }
    void api.run(`Switching keymap to "${p.name}"`, async () => {
      const res = await applyKeymapProfile(dev, snap, p, (s) => api.push({ dir: 'info', text: `${p.name}: ${s}…` }));
      api.setSnap(res.snap);
      if (res.fnLayer) setFnBase(res.fnLayer);
      setDraftAssignments({ ...macroStore.get().assignments });
      keymapProfileStore.setActive(p.id);
      if (layer === 0) setMatrix(res.snap.matrix);
      else setMatrix(res.fnLayer ?? fnBase);
      api.push({
        dir: 'info',
        text: `Keymap "${p.name}": ${res.wrote.length ? `wrote ${res.wrote.join(', ')}` : 'already up to date, nothing written'}${
          res.skipped.length ? `; skipped ${res.skipped.join(', ')}` : ''
        }`,
      });
    });
  };

  const duplicateProfile = (p: KeymapProfile) => {
    const now = new Date().toISOString();
    keymapProfileStore.upsert({ ...structuredClone(p), id: Math.random().toString(36).slice(2, 10), name: `${p.name} copy`, created: now, updated: now });
  };

  const onImportProfiles = async (f: File | undefined) => {
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      const list = (Array.isArray(data?.profiles) ? data.profiles : [data]).map(validateKeymapProfile);
      const existing = new Set(keymapProfileStore.get().profiles.map((p) => p.id));
      for (const p of list) {
        keymapProfileStore.upsert(existing.has(p.id) ? { ...p, id: Math.random().toString(36).slice(2, 10) } : p);
      }
      api.push({ dir: 'info', text: `Imported ${list.length} keymap profile${list.length > 1 ? 's' : ''}` });
    } catch (e) {
      api.setError(`Import failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (importFile.current) importFile.current.value = '';
    }
  };

  const switchLayer = (l: 0 | 1 | 3) =>
    l === 0
      ? setLayer(0)
      : l === 1
        ? api.run('Reading Fn layer', async () => {
            const fn = await dev.readFnLayer!();
            try {
              if (!localStorage.getItem(FN_FIRST)) localStorage.setItem(FN_FIRST, toHex(fn));
            } catch {
              /* restore just won't be offered */
            }
            setFnBase(fn);
            setLayer(1);
          })
        : api.run('Reading Tap/Hold layer', async () => {
            const tap = await dev.readTapLayer!();
            try {
              if (!localStorage.getItem(TAP_FIRST)) localStorage.setItem(TAP_FIRST, toHex(tap));
            } catch {
              /* restore just won't be offered */
            }
            if (dev.readTapThreshold) {
              const th = await dev.readTapThreshold();
              setTapThreshold(th);
              setTapThresholdSaved(th);
            }
            setTapBase(tap);
            setLayer(3);
          });
  const fnFirst = layer === 1 ? loadFirst(FN_FIRST) : null;
  const tapFirst = layer === 3 ? loadFirst(TAP_FIRST) : null;
  const saveTapThreshold = () =>
    tapThreshold !== null &&
    dev.writeTapThreshold &&
    api.run('Saving tap/hold threshold', async () => {
      await dev.writeTapThreshold!(tapThreshold);
      const back = await dev.readTapThreshold!();
      setTapThreshold(back);
      setTapThresholdSaved(back);
      api.push({ dir: 'info', text: `Tap/Hold threshold saved (${back})` });
    });

  /** Preview a hardware layout + tweaks on the pending matrix (saved with the normal Save button). */
  function previewLayout(id = layoutId, t = tweaks) {
    if (!matrix) return;
    let m = matrix;
    let nextDraft = draftAssignments;
    let draftTouched = false;
    for (const [idx, action] of layoutActions(id, t)) {
      if (nextDraft[idx]) {
        if (!draftTouched) {
          nextDraft = { ...nextDraft };
          draftTouched = true;
        }
        delete nextDraft[idx];
      }
      m = setKeyCode(m, idx, encodeAction(action));
    }
    if (draftTouched) setDraftAssignments(nextDraft);
    setMatrix(m);
  }

  const onKnobClick = () => {
    setSel(new Set());
    setKnobOpen(true);
    if (dev?.readSettings && knobMode === null) {
      void api.run('Reading knob mode', async () => setKnobMode((await dev.readSettings!()).knob));
    }
  };
  const saveKnobMode = (mode: 0 | 1) =>
    dev?.writeSettings &&
    api.run('Saving knob mode', async () => {
      await dev.writeSettings!({ knob: mode });
      setKnobMode((await dev.readSettings!()).knob);
      api.push({ dir: 'info', text: `Knob mode set to ${mode === 0 ? 'Volume (media)' : 'Lighting'}` });
    });

  const undoKey = (idx: number) => {
    if (!base || !matrix) return;
    if (layer === 0) {
      const nextDraft = { ...draftAssignments };
      if (macros.assignments[idx]) nextDraft[idx] = macros.assignments[idx];
      else delete nextDraft[idx];
      setDraftAssignments(nextDraft);
    }
    setMatrix(setKeyCode(matrix, idx, getKeyCode(base, idx)));
  };

  return (
    <div className="stack">
      <section className="card">
        <header className="card-h">
          <h2>Keymap profiles</h2>
          <span className="muted small">
            {keymapProfiles.length} saved · switches keys only, keeps lighting
          </span>
        </header>
        {gm.blocked && (
          <p className="banner busy">
            A saved Game Mode undo record can’t be verified for this connection. Check your keyboard settings before saving or switching keymap profiles.
          </p>
        )}
        {gm.status !== 'off' && !gm.blocked && (
          <p className="banner busy">
            Game mode is on. Saving a keymap profile now will include its temporary key changes; turn Game mode off first to save your normal layout.
          </p>
        )}
        {keymapProfiles.length > 0 && (
          <div className="profile-list">
            {keymapProfiles.map((p) => {
              const differs = profileDiffers(p);
              const active = p.id === activeKeymapId && !differs;
              const remapped = countRemappedKeys(fromHex(p.keyMatrix));
              const nMacros = Object.keys(p.macros.assignments).length;
              return (
                <div key={p.id} className={`profile-item${active ? ' on' : ''}`}>
                  <div className="profile-main">
                    {renamingId === p.id ? (
                      <input
                        className="name-input"
                        autoFocus
                        value={renameText}
                        onChange={(e) => setRenameText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && renameText.trim()) {
                            keymapProfileStore.upsert({ ...p, name: renameText.trim(), updated: new Date().toISOString() });
                            setRenamingId(null);
                          }
                          if (e.key === 'Escape') setRenamingId(null);
                        }}
                        onBlur={() => setRenamingId(null)}
                        aria-label="Keymap profile name"
                      />
                    ) : (
                      <b>
                        {p.name}
                        {active && <span className="pill ok small-pill">on keyboard</span>}
                      </b>
                    )}
                    <span className="muted small">
                      {remapped ? `${remapped} remapped key${remapped > 1 ? 's' : ''}` : 'Factory QWERTY'}
                      {nMacros ? ` · ${nMacros} macro key${nMacros > 1 ? 's' : ''}` : ''}
                      {p.fnLayer ? ' · Fn layer' : ''} · {differs ? 'will change keys' : 'matches the keyboard'}
                    </span>
                  </div>
                  <div className="row">
                    <button className={active ? '' : 'primary'} disabled={!!api.busy} onClick={() => switchProfile(p)}>
                      Switch
                    </button>
                    <button disabled={!!api.busy} onClick={() => updateProfile(p)} title="Overwrite this profile with the current key mapping">
                      Update
                    </button>
                    <button onClick={() => { setRenamingId(p.id); setRenameText(p.name); }}>Rename</button>
                    <button onClick={() => duplicateProfile(p)}>Duplicate</button>
                    <button onClick={() => downloadJson(`mk75-keymap-${slug(p.name)}.json`, p)}>Export</button>
                    {confirmDeleteId === p.id ? (
                      <>
                        <button
                          className="danger"
                          onClick={() => {
                            keymapProfileStore.remove(p.id);
                            setConfirmDeleteId(null);
                          }}
                        >
                          Delete
                        </button>
                        <button onClick={() => setConfirmDeleteId(null)}>Cancel</button>
                      </>
                    ) : (
                      <button className="danger-link" onClick={() => setConfirmDeleteId(p.id)}>
                        Delete
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
        <div className="row">
          <input
            className="text-input"
            placeholder={`Keymap ${keymapProfiles.length + 1} (e.g. Coding, Gaming, Mac)`}
            value={profileName}
            onChange={(e) => setProfileName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && saveNewProfile()}
            aria-label="New keymap profile name"
          />
          <button className="primary" onClick={saveNewProfile}>
            Save as profile
          </button>
          {keymapProfiles.length > 0 && (
            <button onClick={() => downloadJson('mk75-keymap-profiles.json', { format: 'mk75-keymap-profiles', version: 1, profiles: keymapProfiles })}>
              Export all
            </button>
          )}
          <button onClick={() => importFile.current?.click()}>Import…</button>
          <input ref={importFile} type="file" accept="application/json,.json" hidden onChange={(e) => void onImportProfiles(e.target.files?.[0])} />
        </div>
      </section>

      <section className="card">
        <header className="card-h">
          <h2>Key mapping ({layer === 1 ? 'Fn layer' : layer === 3 ? 'Tap / Hold layer' : 'base layer'})</h2>
          <span className="muted">{changed.size ? `${changed.size} unsaved change${changed.size > 1 ? 's' : ''}` : 'Select a key to remap it.'}</span>
        </header>
        <Keyboard
          selected={sel}
          onSelect={(s) => {
            setKnobOpen(false);
            setSel(s);
          }}
          onKnob={onKnobClick}
          knobSelected={knobOpen}
          highlight={(k) => changed.has(k.index)}
          sublabel={(k) => {
            if (k.index === FN_INDEX) return undefined;
            if (layer !== 0) return getKeyCode(matrix, k.index) ? describe(k.index) : undefined;
            const a = decodeAction(getKeyCode(matrix, k.index));
            const d = defaultAction(k.index);
            return d && encodeAction(d) === encodeAction(a) ? undefined : describe(k.index);
          }}
        />
        {dev.readFnLayer && (
          <div className="row">
            <span className="field-l">Layer</span>
            <button className={layer === 0 ? 'primary' : ''} disabled={!!changed.size || !!api.busy} onClick={() => switchLayer(0)}>
              Base
            </button>
            <button className={layer === 1 ? 'primary' : ''} disabled={!!changed.size || !!api.busy} onClick={() => switchLayer(1)}>
              Fn layer
            </button>
            {dev.readTapLayer && (
              <button className={layer === 3 ? 'primary' : ''} disabled={!!changed.size || !!api.busy} onClick={() => switchLayer(3)}>
                Tap / Hold
              </button>
            )}
            <span className="likely">experimental</span>
            {layer === 1 && (
              <span className="hint">
                What each key does while Fn is held. Mode, pairing and battery keys are locked so you can't lose them.
              </span>
            )}
            {layer === 3 && (
              <span className="hint">
                Layout B layer 3 (Tap / Hold). Protected firmware cells stay locked, and Restore Tap layer reverts to the original read.
              </span>
            )}
          </div>
        )}
        {layer === 3 && tapThreshold !== null && dev.writeTapThreshold && (
          <div className="row">
            <label className="chk">
              Tap/Hold threshold (byte 0x16):{' '}
              <input
                type="range"
                min={0}
                max={255}
                value={tapThreshold}
                onChange={(e) => setTapThreshold(Number(e.target.value))}
                style={{ width: 140 }}
              />
              <b>{tapThreshold}</b>
            </label>
            <button
              className="primary"
              disabled={tapThreshold === tapThresholdSaved || !!api.busy}
              onClick={saveTapThreshold}
            >
              Save threshold
            </button>
          </div>
        )}
        {layer === 0 && <div className="layout-row">
          <label className="field-l" htmlFor="layout-select">
            Layout
          </label>
          <select
            id="layout-select"
            value={layoutId}
            onChange={(e) => {
              setLayoutId(e.target.value);
              previewLayout(e.target.value, tweaks);
            }}
          >
            {LAYOUTS.map((l) => (
              <option key={l.id} value={l.id}>
                {l.name}
              </option>
            ))}
          </select>
          {(
            [
              ['macSwap', 'Mac: Ctrl · Option · Cmd'],
              ['capsToCtrl', 'Caps Lock → Ctrl'],
              ['capsToEsc', 'Caps Lock → Esc'],
            ] as const
          ).map(([k, label]) => (
            <label key={k} className="chk">
              <input
                type="checkbox"
                checked={!!tweaks[k]}
                onChange={(e) => {
                  const t = { ...tweaks, [k]: e.target.checked };
                  if (k === 'capsToCtrl' && e.target.checked) t.capsToEsc = false;
                  if (k === 'capsToEsc' && e.target.checked) t.capsToCtrl = false;
                  setTweaks(t);
                  previewLayout(layoutId, t);
                }}
              />
              {label}
            </label>
          ))}
          <span className="hint">Stored in the keyboard: keep your computer on US QWERTY. Review the highlighted keys, then Save.</span>
        </div>}
        <div className="actions">
          <button className="primary" disabled={!changed.size || !!api.busy} onClick={save}>
            Save to keyboard
          </button>
          <button
            disabled={!changed.size}
            onClick={() => {
              if (layer === 0) setDraftAssignments({ ...macros.assignments });
              setMatrix(base);
            }}
          >
            Revert all
          </button>
          {fnFirst && base && fnFirst.some((b, i) => b !== base[i]) && (
            <button onClick={() => setMatrix(fnFirst)} title="The Fn layer as this browser first read it from the keyboard">
              Restore Fn layer
            </button>
          )}
          {tapFirst && base && tapFirst.some((b, i) => b !== base[i]) && (
            <button onClick={() => setMatrix(tapFirst)} title="The Tap/Hold layer as this browser first read it from the keyboard">
              Restore Tap layer
            </button>
          )}
        </div>
        {foreignMacros.length > 0 && (
          <p className="hint warn">
            {foreignMacros.map((k) => k.label).join(', ')} {foreignMacros.length > 1 ? 'have' : 'has'} a macro that wasn't made in this browser.
            Saving macros from here overwrites the keyboard's macro storage, so reassign or reset those keys.
          </p>
        )}
        {changed.size > 0 && base && (
          <details className="keymap-diff" open>
            <summary className="small muted">
              Pending changes ({changed.size})
            </summary>
            <ul className="diff-list small">
              {[...changed].map((idx) => {
                const k = MK75_KEYS.find((x) => x.index === idx);
                const oldAction = decodeAction(getKeyCode(base, idx));
                const oldLabel = oldAction.kind === 'macro'
                  ? (macros.assignments[idx] ? macros.macros.find((m) => m.id === macros.assignments[idx].macroId)?.name : undefined) ?? 'Macro'
                  : describeAction(oldAction);
                return (
                  <li key={idx}>
                    <span>
                      <b>{k?.label ?? `#${idx}`}</b>: {oldLabel} → <b>{describe(idx)}</b>
                    </span>
                    <button className="x-btn" onClick={() => undoKey(idx)} aria-label={`Undo ${k?.label ?? idx}`} title="Undo this key">
                      ×
                    </button>
                  </li>
                );
              })}
            </ul>
          </details>
        )}
      </section>

      {knobOpen && (
        <section className="card">
          <header className="card-h">
            <h2>Rotary knob</h2>
            <button className="x-btn" onClick={() => setKnobOpen(false)} aria-label="Close knob card">
              ×
            </button>
          </header>
          <p className="muted small">
            The knob switches between two firmware modes: <b>Volume</b> (turn for volume, press to mute) and <b>Lighting</b> (turn for brightness, press to change effect).
          </p>
          {dev.readSettings && dev.writeSettings ? (
            <div className="row">
              <button className={knobMode === 0 ? 'primary' : ''} disabled={!!api.busy} onClick={() => saveKnobMode(0)}>
                Volume (media)
              </button>
              <button className={knobMode === 1 ? 'primary' : ''} disabled={!!api.busy} onClick={() => saveKnobMode(1)}>
                Lighting (brightness / effect)
              </button>
            </div>
          ) : (
            <p className="hint">On this firmware revision, hold the knob down for 3 seconds on the keyboard to switch modes.</p>
          )}
        </section>
      )}

      {key && (
        <section className="card">
          <header className="card-h">
            <h2>
              {key.label} <span className="muted">→ {current ? describe(key.index) : '—'}</span>
            </h2>
            <span className="muted mono">matrix #{key.index}</span>
          </header>
          {isFn ? (
            <p className="muted">
              {index === FN_INDEX ? 'Fn is handled by the firmware and can\'t be remapped.' : 'This is a keyboard function (mode, pairing or battery) and is locked.'}
            </p>
          ) : (
            <div className="assign">
              <div className="field">
                <span className="field-l">Press a key or combination</span>
                <button className={capture ? 'capture on' : 'capture'} onClick={() => setCapture(!capture)}>
                  {capture ? 'Listening… press a key or combination' : 'Click, then press'}
                </button>
              </div>
              <div className="field">
                <span className="field-l">Keyboard key</span>
                <div className="row">
                  {(['LCtrl', 'LShift', 'LAlt', 'LGui'] as const).map((m) => (
                    <label key={m} className="chk">
                      <input type="checkbox" checked={!!(mods & MOD[m])} onChange={(e) => setMods(e.target.checked ? mods | MOD[m] : mods & ~MOD[m])} />
                      {m.slice(1).replace('Gui', 'Win')}
                    </label>
                  ))}
                  <select value={keySel} onChange={(e) => setKeySel(e.target.value)} aria-label="Key">
                    <option value="">Choose key…</option>
                    {HID_KEYS.map((k) => (
                      <option key={k.code} value={k.usage}>
                        {k.label}
                      </option>
                    ))}
                    {HID_MODIFIERS.map((k) => (
                      <option key={k.code} value={`m${k.usage}`}>
                        {k.label}
                      </option>
                    ))}
                  </select>
                  <button
                    disabled={!keySel}
                    onClick={() =>
                      assign(keySel.startsWith('m') ? { kind: 'modifier', usage: Number(keySel.slice(1)) } : { kind: 'key', usage: Number(keySel), mods })
                    }
                  >
                    Assign
                  </button>
                </div>
              </div>
              <Picker label="Media" items={CONSUMER_KEYS.map((c) => ({ label: c.label, a: { kind: 'consumer', usage: c.usage } as KeyAction }))} onPick={assign} />
              <Picker
                label="Mouse"
                items={[
                  ...MOUSE_BUTTONS.map((l, i) => ({ label: l, a: { kind: 'mouse', button: i } as KeyAction })),
                  ...(dev.caps.mouseExtras ? LAYOUT_B_MOUSE_BUTTONS.map((m) => ({ label: m.label, a: { kind: 'mouse', button: m.button } as KeyAction })) : []),
                ]}
                onPick={assign}
              />
              {layer === 0 && <div className="field">
                <span className="field-l">Macro</span>
                {!dev.caps.macros ? (
                  <p className="hint">Macros are not supported on this receiver type. Connect the USB cable.</p>
                ) : macros.macros.length === 0 ? (
                  <p className="hint">Create macros on the Macros tab first.</p>
                ) : (
                  <div className="row">
                    <select value={macroSel} onChange={(e) => setMacroSel(e.target.value)} aria-label="Macro">
                      <option value="">Choose macro…</option>
                      {macros.macros.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.name}
                        </option>
                      ))}
                    </select>
                    <select value={macroMode} onChange={(e) => setMacroMode(Number(e.target.value))} aria-label="Repeat mode">
                      {(dev.caps.macros === 'store' ? STORE_REPEAT_LABELS : REPEAT_LABELS).map((r) => (
                        <option key={r.mode} value={r.mode}>
                          {r.label}
                        </option>
                      ))}
                    </select>
                    <button disabled={!macroSel} onClick={assignMacro}>
                      Assign macro
                    </button>
                  </div>
                )}
              </div>}
              <Picker label="Shortcuts" items={SHORTCUTS.map((s) => ({ label: s.label, a: { kind: 'key', usage: s.usage, mods: s.mods } as KeyAction }))} onPick={assign} />
              <div className="row">
                <button onClick={() => assign({ kind: 'disabled' })}>Disable key</button>
                <button
                  hidden={layer !== 0}
                  disabled={!defaultAction(index)}
                  onClick={() => {
                    const d = defaultAction(index);
                    if (d) assign(d);
                  }}
                >
                  Reset to default
                </button>
                <button
                  onClick={() => {
                    if (!base) return;
                    if (layer === 0) {
                      const nextDraft = { ...draftAssignments };
                      if (macros.assignments[index]) nextDraft[index] = macros.assignments[index];
                      else delete nextDraft[index];
                      setDraftAssignments(nextDraft);
                    }
                    setMatrix(setKeyCode(matrix, index, getKeyCode(base, index)));
                  }}
                >
                  Undo this key
                </button>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}

function Picker({ label, items, onPick }: { label: string; items: { label: string; a: KeyAction }[]; onPick: (a: KeyAction) => void }) {
  return (
    <div className="field">
      <span className="field-l">{label}</span>
      <div className="chips">
        {items.map((it) => (
          <button key={it.label} className="chip" onClick={() => onPick(it.a)}>
            {it.label}
          </button>
        ))}
      </div>
    </div>
  );
}
