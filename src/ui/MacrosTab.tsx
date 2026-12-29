import { useEffect, useMemo, useRef, useState } from 'react';
import { MK75_KEYS } from '../device/mk75Layout';
import { decodeAction, getKeyCode, HID_KEYS, HID_MODIFIERS } from '../protocol/keycodes';
import {
  decodeMacroStore,
  insertEvents,
  MACRO_SLOT,
  macroBytes,
  macroEntryStoreBytes,
  macroStoreBytes,
  MAX_MACROS,
  MOUSE_USAGE,
  moveEvent,
  parseImportedMacros,
  RepeatMode,
  scaleDelays,
  setAllDelays,
  STORE_BYTES,
  unmatchedEventIndices,
  type Macro,
  type MacroAssignment,
  type MacroEvent,
  type MacroFormat,
} from '../protocol/macro';
import { splitText, textToEvents } from '../protocol/textMacro';
import { macroStore, newId, useMacros } from './macroStore';
import { useDirtyGuard } from './dirtyStore';
import { saveKeysAndMacros } from './saveKeys';
import type { DeviceApi } from './useDevice';

const CODE_TO_USAGE = new Map<string, number>([...HID_KEYS.map((k) => [k.code, k.usage] as const), ...HID_MODIFIERS.map((m) => [m.code, m.usage] as const)]);
const USAGE_LABEL = new Map<number, string>([
  ...HID_KEYS.map((k) => [k.usage, k.label] as const),
  ...HID_MODIFIERS.map((m) => [m.usage, m.label] as const),
  [MOUSE_USAGE.left, 'Mouse left'],
  [MOUSE_USAGE.right, 'Mouse right'],
  [MOUSE_USAGE.middle, 'Mouse middle'],
]);
const MOUSE_BTN: Record<number, number> = { 0: MOUSE_USAGE.left, 1: MOUSE_USAGE.middle, 2: MOUSE_USAGE.right };

export const REPEAT_LABELS: { mode: (typeof RepeatMode)[keyof typeof RepeatMode]; label: string }[] = [
  { mode: RepeatMode.Once, label: 'Play once' },
  { mode: RepeatMode.UntilReleased, label: 'Repeat while held' },
  { mode: RepeatMode.UntilAnyKey, label: 'Repeat until any key' },
];
/** Same mode numbers behave differently on layout-B boards (hw-re-docs, real MK75). */
export const STORE_REPEAT_LABELS: typeof REPEAT_LABELS = [
  { mode: RepeatMode.Once, label: 'Play once' },
  { mode: RepeatMode.UntilReleased, label: 'Repeat until any key' },
  { mode: RepeatMode.UntilAnyKey, label: 'Toggle (press again to stop)' },
];

function downloadJson(name: string, data: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'macro';

export function MacrosTab({ api }: { api: DeviceApi }) {
  const store = useMacros();
  const [editing, setEditing] = useState<Macro | null>(store.macros[0] ?? null);
  const [recording, setRecording] = useState(false);
  const [recordDelays, setRecordDelays] = useState(true);
  const [fixedDelay, setFixedDelay] = useState(20);
  const [addUsage, setAddUsage] = useState<number>(0x04); // A
  const [addKind, setAddKind] = useState<'press' | 'down' | 'up'>('press');
  const [addDelay, setAddDelay] = useState(20);
  const [bulkDelay, setBulkDelay] = useState(20);
  const importFile = useRef<HTMLInputElement>(null);
  const lastT = useRef(0);
  const evRef = useRef<MacroEvent[]>([]);

  const format: MacroFormat = api.dev?.caps.macros === 'store' ? 'store' : 'slots';

  /** Append an event; the previous event's delay becomes the time since it happened. */
  const recordEvent = (usage: number, down: boolean) => {
    const now = performance.now();
    const list = evRef.current;
    if (list.length) list[list.length - 1].delay = recordDelays ? Math.min(60000, Math.round(now - lastT.current)) : fixedDelay;
    lastT.current = now;
    list.push({ usage, down, delay: recordDelays ? 10 : fixedDelay });
    setEditing((e) => (e ? { ...e, events: [...list] } : e));
  };
  const recordRef = useRef(recordEvent);
  recordRef.current = recordEvent;

  useEffect(() => {
    if (!recording) return;
    const push = (usage: number, down: boolean) => recordRef.current(usage, down);
    const kd = (e: KeyboardEvent) => {
      e.preventDefault();
      if (e.repeat) return;
      const u = CODE_TO_USAGE.get(e.code);
      if (u !== undefined) push(u, true);
    };
    const ku = (e: KeyboardEvent) => {
      e.preventDefault();
      const u = CODE_TO_USAGE.get(e.code);
      if (u !== undefined) push(u, false);
    };
    window.addEventListener('keydown', kd, true);
    window.addEventListener('keyup', ku, true);
    return () => {
      window.removeEventListener('keydown', kd, true);
      window.removeEventListener('keyup', ku, true);
    };
  }, [recording]);

  const assignedKeys = (id: string) =>
    Object.entries(store.assignments)
      .filter(([, a]) => a.macroId === id)
      .map(([k]) => MK75_KEYS.find((x) => x.index === Number(k))?.label ?? `#${k}`);

  const startRecord = () => {
    if (!editing) return;
    evRef.current = [];
    lastT.current = performance.now();
    setEditing({ ...editing, events: [] });
    setRecording(true);
  };
  const stopRecord = () => setRecording(false);
  const saveMacro = () => editing && macroStore.upsert(editing);
  const newMacro = () => {
    if (store.macros.length >= MAX_MACROS) return;
    const m = { id: newId(), name: `Macro ${store.macros.length + 1}`, events: [] };
    macroStore.upsert(m);
    setEditing(m);
  };
  const duplicateMacro = (m: Macro) => {
    if (store.macros.length >= MAX_MACROS) return;
    const copy: Macro = { ...structuredClone(m), id: newId(), name: `${m.name} copy` };
    macroStore.upsert(copy);
    setEditing(copy);
  };
  const setEv = (i: number, patch: Partial<MacroEvent>) =>
    editing && setEditing({ ...editing, events: editing.events.map((e, j) => (j === i ? { ...e, ...patch } : e)) });
  const delEv = (i: number) => editing && setEditing({ ...editing, events: editing.events.filter((_, j) => j !== i) });
  const moveEv = (from: number, to: number) => editing && setEditing({ ...editing, events: moveEvent(editing.events, from, to) });
  const addEvAt = (at: number) => {
    if (!editing) return;
    const d = Math.max(3, Math.round(addDelay));
    const added: MacroEvent[] =
      addKind === 'press'
        ? [
            { usage: addUsage, down: true, delay: d },
            { usage: addUsage, down: false, delay: d },
          ]
        : [{ usage: addUsage, down: addKind === 'down', delay: d }];
    setEditing({ ...editing, events: insertEvents(editing.events, at, added) });
  };

  const slotBytes = editing ? macroBytes(editing.events) : 0;
  const entryStoreBytes = editing ? macroEntryStoreBytes(editing) : 0;
  const dirty = !!editing && JSON.stringify(store.macros.find((m) => m.id === editing.id)) !== JSON.stringify(editing);
  useDirtyGuard('Macros', dirty);
  const assignedCount = Object.keys(store.assignments).length;
  const assignedIds = new Set(Object.values(store.assignments).map((a) => a.macroId));
  const storeUsed = format === 'store' ? macroStoreBytes(store.macros.filter((m) => assignedIds.has(m.id))) : null;
  const unmatched = useMemo(() => (editing ? unmatchedEventIndices(editing.events) : new Set<number>()), [editing]);

  const writeAll = () =>
    api.snap &&
    api.run('Writing macros', async () => {
      if (editing && dirty) macroStore.upsert(editing);
      await saveKeysAndMacros(api, api.snap!.matrix);
    });

  const importFromKeyboard = () =>
    api.dev?.readMacroStore &&
    api.snap &&
    api.run('Reading macros from keyboard', async () => {
      const raw = await api.dev!.readMacroStore!();
      const { macros, warnings } = decodeMacroStore(raw);
      for (const w of warnings) api.push({ dir: 'info', text: w });
      if (!macros.length) {
        api.push({ dir: 'info', text: 'No macros found in keyboard memory.' });
        return;
      }
      const imported: Macro[] = macros.map((m) => ({ ...m, id: newId() }));
      const assignments: Record<number, MacroAssignment> = { ...macroStore.get().assignments };
      for (const k of MK75_KEYS) {
        const action = decodeAction(getKeyCode(api.snap!.matrix, k.index));
        if (action.kind === 'macro' && action.slot >= 0 && action.slot < imported.length) {
          const mode = action.mode === 2 ? RepeatMode.UntilReleased : action.mode === 4 ? RepeatMode.UntilAnyKey : RepeatMode.Once;
          assignments[k.index] = { macroId: imported[action.slot].id, mode };
        }
      }
      const existing = macroStore.get().macros;
      const room = Math.max(0, MAX_MACROS - existing.length);
      const added = imported.slice(0, room);
      macroStore.replaceAll({ macros: [...existing, ...added], assignments });
      if (added[0]) setEditing(added[0]);
      api.push({ dir: 'info', text: `Imported ${added.length} macro${added.length === 1 ? '' : 's'} from keyboard` });
    });

  const onImportJson = async (f: File | undefined) => {
    if (!f) return;
    try {
      const parsed = parseImportedMacros(await f.text());
      const room = Math.max(0, MAX_MACROS - store.macros.length);
      const toAdd = parsed.slice(0, room).map((m) => ({ ...m, id: newId() }));
      toAdd.forEach((m) => macroStore.upsert(m));
      if (toAdd[0]) setEditing(toAdd[0]);
      api.push({ dir: 'info', text: `Imported ${toAdd.length} macro${toAdd.length === 1 ? '' : 's'}` });
    } catch (e) {
      api.setError(`Import failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      if (importFile.current) importFile.current.value = '';
    }
  };

  return (
    <div className="panel-grid">
      <section className="card">
        <header className="card-h">
          <h2>Macros</h2>
          <span className="muted">
            {store.macros.length}/{MAX_MACROS}
          </span>
        </header>
        <div className="macro-list">
          {store.macros.length === 0 && <p className="muted">No macros yet.</p>}
          {store.macros.map((m) => (
            <button key={m.id} className={`macro-item${editing?.id === m.id ? ' on' : ''}`} onClick={() => !recording && setEditing(m)}>
              <b>{m.name}</b>
              <span className="muted small">
                {m.events.length} events{assignedKeys(m.id).length ? ` · on ${assignedKeys(m.id).join(', ')}` : ''}
              </span>
            </button>
          ))}
        </div>
        <div className="actions">
          <button onClick={newMacro} disabled={recording || store.macros.length >= MAX_MACROS}>
            New macro
          </button>
          <button className="primary" onClick={writeAll} disabled={!api.snap || !!api.busy || recording || assignedCount === 0 || !api.dev?.caps.macros}>
            Write macros to keyboard
          </button>
          {api.dev?.readMacroStore && api.dev.caps.macros === 'store' && (
            <button onClick={importFromKeyboard} disabled={!!api.busy || recording} title="Read macros stored in the keyboard's macro memory">
              Import from keyboard
            </button>
          )}
        </div>
        <div className="row">
          <button onClick={() => downloadJson('mk75-macros.json', { format: 'mk75-macros', version: 1, macros: store.macros })} disabled={!store.macros.length}>
            Export all
          </button>
          <button onClick={() => importFile.current?.click()} disabled={recording || store.macros.length >= MAX_MACROS}>
            Import JSON…
          </button>
          <input ref={importFile} type="file" accept="application/json,.json" hidden onChange={(e) => void onImportJson(e.target.files?.[0])} />
        </div>
        <TextMacroPanel
          count={store.macros.length}
          format={format}
          onCreate={(ms) => {
            ms.forEach((m) => macroStore.upsert(m));
            setEditing(ms[0]);
          }}
        />
        {storeUsed !== null && (
          <p className={`hint${storeUsed > STORE_BYTES ? ' warn' : ''}`}>
            Keyboard macro memory: {storeUsed} of {STORE_BYTES} bytes used by assigned macros
            {storeUsed > STORE_BYTES ? '. Too much to save: shorten or unassign some.' : '.'}
          </p>
        )}
        {api.dev && !api.dev.caps.macros && (
          <p className="hint warn">You can edit macros here, but this receiver type can't store them. Connect the USB cable.</p>
        )}
        <p className="hint">
          Assign macros to keys on the <b>Key mapping</b> tab.
          {format === 'store'
            ? ' Layout B boards share a 4,096-byte macro store across all assigned macros.'
            : ' Classic wired boards store up to 32 macros of 128 bytes each.'}
        </p>
      </section>

      {editing && (
        <section className="card">
          <header className="card-h">
            <input className="name-input" value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} aria-label="Macro name" />
            <div className="row">
              <button onClick={() => duplicateMacro(editing)} disabled={recording || store.macros.length >= MAX_MACROS}>
                Duplicate
              </button>
              <button onClick={() => downloadJson(`mk75-macro-${slug(editing.name)}.json`, editing)}>Export</button>
              <button className="danger-link" onClick={() => { macroStore.remove(editing.id); setEditing(null); }} disabled={recording}>
                Delete
              </button>
            </div>
          </header>
          <div className="row">
            {recording ? (
              <button className="primary rec" onClick={stopRecord}>
                ■ Stop recording
              </button>
            ) : (
              <button className="primary" onClick={startRecord}>
                ● Record
              </button>
            )}
            <label className="chk">
              <input type="checkbox" checked={recordDelays} onChange={(e) => setRecordDelays(e.target.checked)} disabled={recording} /> record delays
            </label>
            {!recordDelays && (
              <label className="chk">
                fixed <input type="number" min={3} max={60000} value={fixedDelay} onChange={(e) => setFixedDelay(Number(e.target.value))} style={{ width: 70 }} /> ms
              </label>
            )}
          </div>
          {recording && (
            <div
              className="mouse-pad"
              onMouseDown={(e) => {
                e.preventDefault();
                if (MOUSE_BTN[e.button]) recordEvent(MOUSE_BTN[e.button], true);
              }}
              onMouseUp={(e) => {
                e.preventDefault();
                if (MOUSE_BTN[e.button]) recordEvent(MOUSE_BTN[e.button], false);
              }}
              onContextMenu={(e) => e.preventDefault()}
            >
              Type on your keyboard, or click here to record mouse buttons (left / middle / right)
            </div>
          )}
          {format === 'store' ? (
            <div className="capacity" title="Layout B shared 4,096-byte macro store">
              <div style={{ width: `${Math.min(100, (entryStoreBytes / STORE_BYTES) * 100)}%` }} className={entryStoreBytes > STORE_BYTES ? 'over' : ''} />
              <span className="small muted">
                This macro: {entryStoreBytes} B · assigned total: {storeUsed ?? 0}/{STORE_BYTES} B
              </span>
            </div>
          ) : (
            <div className="capacity" title="Bytes used in the 128-byte macro slot">
              <div style={{ width: `${Math.min(100, (slotBytes / MACRO_SLOT) * 100)}%` }} className={slotBytes > MACRO_SLOT - 2 ? 'over' : ''} />
              <span className="small muted">
                {slotBytes}/{MACRO_SLOT} bytes
              </span>
            </div>
          )}
          <div className="row">
            <select value={addUsage} onChange={(e) => setAddUsage(Number(e.target.value))} aria-label="Event key" disabled={recording}>
              <optgroup label="Keys">
                {HID_KEYS.map((k) => (
                  <option key={k.code} value={k.usage}>
                    {k.label}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Modifiers">
                {HID_MODIFIERS.map((m) => (
                  <option key={m.code} value={m.usage}>
                    {m.label}
                  </option>
                ))}
              </optgroup>
              <optgroup label="Mouse">
                <option value={MOUSE_USAGE.left}>Mouse left</option>
                <option value={MOUSE_USAGE.middle}>Mouse middle</option>
                <option value={MOUSE_USAGE.right}>Mouse right</option>
              </optgroup>
            </select>
            <select value={addKind} onChange={(e) => setAddKind(e.target.value as 'press' | 'down' | 'up')} aria-label="Event action" disabled={recording}>
              <option value="press">Press &amp; release</option>
              <option value="down">Down only</option>
              <option value="up">Up only</option>
            </select>
            <input type="number" min={3} max={60000} value={addDelay} onChange={(e) => setAddDelay(Math.max(3, Number(e.target.value)))} style={{ width: 64 }} aria-label="New event delay ms" disabled={recording} />
            <button onClick={() => addEvAt(editing.events.length)} disabled={recording}>
              + Add event
            </button>
          </div>
          {editing.events.length > 0 && (
            <div className="row">
              <span className="muted small">Bulk delays:</span>
              <input type="number" min={3} max={60000} value={bulkDelay} onChange={(e) => setBulkDelay(Math.max(3, Number(e.target.value)))} style={{ width: 64 }} aria-label="Bulk delay ms" disabled={recording} />
              <button onClick={() => setEditing({ ...editing, events: setAllDelays(editing.events, bulkDelay) })} disabled={recording}>
                Set all
              </button>
              <button onClick={() => setEditing({ ...editing, events: scaleDelays(editing.events, 0.5) })} disabled={recording}>
                0.5×
              </button>
              <button onClick={() => setEditing({ ...editing, events: scaleDelays(editing.events, 2) })} disabled={recording}>
                2×
              </button>
            </div>
          )}
          {unmatched.size > 0 && (
            <p className="hint warn">
              {unmatched.size} event{unmatched.size === 1 ? ' has' : 's have'} an unmatched press/release (highlighted below).
            </p>
          )}
          <div className="events">
            {editing.events.length === 0 && <p className="muted">Press Record, or use + Add event to build a sequence.</p>}
            {editing.events.map((ev, i) => (
              <div key={i} className={`event${unmatched.has(i) ? ' unmatched' : ''}`}>
                <span className={`ev-dir ${ev.down ? 'down' : 'up'}`}>{ev.down ? '↓' : '↑'}</span>
                <span className="ev-key">{USAGE_LABEL.get(ev.usage) ?? `0x${ev.usage.toString(16)}`}</span>
                <label className="small muted">
                  then wait{' '}
                  <input type="number" min={3} max={6553500} value={ev.delay} onChange={(e) => setEv(i, { delay: Math.max(0, Number(e.target.value)) })} /> ms
                </label>
                <button className="x-btn" onClick={() => moveEv(i, i - 1)} disabled={i === 0 || recording} aria-label="Move up" title="Move up">
                  ↑
                </button>
                <button className="x-btn" onClick={() => moveEv(i, i + 1)} disabled={i === editing.events.length - 1 || recording} aria-label="Move down" title="Move down">
                  ↓
                </button>
                <button className="x-btn" onClick={() => addEvAt(i + 1)} disabled={recording} aria-label="Insert after" title="Insert event after this step">
                  +
                </button>
                <button className="x-btn" onClick={() => delEv(i)} disabled={recording} aria-label="Remove event">
                  ×
                </button>
              </div>
            ))}
          </div>
          <div className="actions">
            <button className="primary" onClick={saveMacro} disabled={!dirty || recording}>
              Save macro
            </button>
            <button onClick={() => setEditing(store.macros.find((m) => m.id === editing.id) ?? editing)} disabled={!dirty || recording}>
              Revert
            </button>
          </div>
          <p className="hint">
            {format === 'store'
              ? 'Layout B MK75 macros support keyboard keys, modifiers and left/right/middle mouse buttons inside a shared 4,096-byte store (up to ~1,000 events total).'
              : 'Classic wired MK75 macros support keyboard keys, modifiers and left/right/middle mouse buttons (about 60 events per 128-byte slot).'}
          </p>
        </section>
      )}
    </div>
  );
}

/** "New from text": builds macro events from typed text (US layout), splitting across macros if needed. */
function TextMacroPanel({ count, format, onCreate }: { count: number; format: MacroFormat; onCreate: (m: Macro[]) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [name, setName] = useState('');
  const [delay, setDelay] = useState(5);
  const r = textToEvents(text, delay, format);
  const parts = r.fits ? [text] : splitText(text, delay, format);
  const room = MAX_MACROS - count;

  const create = () => {
    const base = name.trim() || (text.trim().slice(0, 24) || 'Text macro');
    const ms = parts.map((t, i) => ({
      id: newId(),
      name: parts.length > 1 ? `${base} (${i + 1}/${parts.length})` : base,
      events: textToEvents(t, delay, format).events,
    }));
    onCreate(ms);
    setText('');
    setName('');
    setOpen(false);
  };

  if (!open)
    return (
      <button onClick={() => setOpen(true)} disabled={room <= 0} style={{ alignSelf: 'flex-start' }}>
        New from text…
      </button>
    );
  return (
    <div className="text-macro">
      <span className="field-l">New macro from text</span>
      <textarea
        className="text-input"
        rows={3}
        placeholder="e.g. your email address or a signature"
        value={text}
        onChange={(e) => setText(e.target.value)}
        aria-label="Macro text"
      />
      <div className="row">
        <input className="text-input" placeholder="Name (optional)" value={name} onChange={(e) => setName(e.target.value)} aria-label="Macro name" />
        <label className="chk">
          delay <input type="number" min={3} max={500} value={delay} onChange={(e) => setDelay(Number(e.target.value))} style={{ width: 64 }} /> ms
        </label>
      </div>
      <div className="capacity" title={format === 'store' ? 'Bytes used in the 4,096-byte layout-B store' : 'Bytes used in one 128-byte macro slot'}>
        <div style={{ width: `${Math.min(100, (r.bytes / r.limit) * 100)}%` }} className={r.fits ? '' : 'over'} />
        <span className="small muted">
          {r.bytes}/{r.limit} bytes{r.fits ? '' : ` · will be split into ${parts.length} macros`}
        </span>
      </div>
      {r.unsupported.length > 0 && <p className="hint warn">Skipped (not on a US keyboard): {r.unsupported.join(' ')}</p>}
      {parts.length > room && <p className="hint warn">Not enough free macro slots ({room} left).</p>}
      <div className="row">
        <button className="primary" disabled={!r.events.length || parts.length > room} onClick={create}>
          Create {parts.length > 1 ? `${parts.length} macros` : 'macro'}
        </button>
        <button onClick={() => setOpen(false)}>Cancel</button>
      </div>
      <p className="hint">Types as on a US layout; set your computer to US English for exact symbols.</p>
    </div>
  );
}
