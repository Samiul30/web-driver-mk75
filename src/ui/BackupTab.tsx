import { useRef, useState } from 'react';
import type { KeyboardSettings, SideLights } from '../protocol/device';
import { parseLedMatrix, type RGB } from '../protocol/lighting';
import { buildBackup, parseBackup, restoreBackup, type BackupFile } from './backup';
import { useDeviceLog, type DeviceApi } from './useDevice';

const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');

export function BackupTab({ api }: { api: DeviceApi }) {
  const { snap, dev } = api;
  const log = useDeviceLog();
  const file = useRef<HTMLInputElement>(null);
  const [pending, setPending] = useState<BackupFile | null>(null);
  const connected = !!snap && !!dev;

  const exportBackup = () =>
    snap &&
    dev &&
    api.run('Preparing backup', async () => {
      // Optional layout-B blocks aren't in the snapshot; read each safely so one failed read never aborts the backup.
      let side: SideLights | undefined;
      if (dev.readSideLights) {
        try {
          side = await dev.readSideLights();
        } catch (e) {
          api.push({ dir: 'error', text: `Backup saved without the side lights: ${e instanceof Error ? e.message : String(e)}` });
        }
      }
      let fnLayer: Uint8Array | undefined;
      if (dev.readFnLayer) {
        try {
          fnLayer = await dev.readFnLayer();
        } catch (e) {
          api.push({ dir: 'error', text: `Backup saved without the Fn layer: ${e instanceof Error ? e.message : String(e)}` });
        }
      }
      let settings: KeyboardSettings | undefined;
      if (dev.readSettings) {
        try {
          settings = await dev.readSettings();
        } catch (e) {
          api.push({ dir: 'error', text: `Backup saved without debounce/knob settings: ${e instanceof Error ? e.message : String(e)}` });
        }
      }
      let perKey: Record<number, RGB> | undefined;
      if (dev.readLedMatrix) {
        try {
          const parsed = parseLedMatrix(await dev.readLedMatrix());
          if (Object.keys(parsed).length) perKey = parsed;
        } catch (e) {
          api.push({ dir: 'error', text: `Per-key readback failed; using browser colours: ${e instanceof Error ? e.message : String(e)}` });
        }
      }
      const b = buildBackup(snap, side, { fnLayer, settings, perKey });
      const url = URL.createObjectURL(new Blob([JSON.stringify(b, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `mk75-backup-${b.created.slice(0, 19).replace(/[:T]/g, '-')}.json`;
      a.click();
      URL.revokeObjectURL(url);
    });

  const onFile = async (f: File | undefined) => {
    if (!f) return;
    try {
      setPending(parseBackup(await f.text()));
    } catch (e) {
      api.setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (file.current) file.current.value = '';
    }
  };

  const restore = () =>
    pending &&
    dev &&
    snap &&
    api.run('Restoring backup', async () => {
      const res = await restoreBackup(dev, snap, pending);
      api.setSnap(res.snap);
      for (const n of res.notes) api.push({ dir: 'info', text: n });
      api.push({ dir: 'info', text: `Restored backup from ${pending.created}` });
      setPending(null);
    });

  return (
    <div className="panel-grid">
      <section className="card">
        <header className="card-h">
          <h2>Backup &amp; restore</h2>
        </header>
        <p className="muted">
          Save the keyboard's lighting profile, key matrix, Fn layer, colour palette, side lights and debounce/knob settings, plus your
          per-key colours, macros, profiles and browser settings before experimenting.
        </p>
        <div className="actions">
          <button className="primary" onClick={exportBackup} disabled={!connected || !!api.busy} title={!connected ? 'Connect your MK75 to download a backup' : undefined}>
            Download backup
          </button>
          <button onClick={() => file.current?.click()}>Load backup…</button>
          <input ref={file} type="file" accept="application/json,.json" hidden onChange={(e) => onFile(e.target.files?.[0])} />
        </div>
        {pending && (
          <div className="confirm">
            <p>
              Backup from <b>{new Date(pending.created).toLocaleString()}</b> is valid
              {connected ? ' — overwrite lighting, palette, key mapping' : ' — connect your MK75 to restore lighting, palette, key mapping'}
              {[
                pending.fnLayer && 'Fn layer',
                pending.perKey && Object.keys(pending.perKey).length > 0 && 'per-key colours',
                pending.sideLights && 'side lights',
                pending.settings && 'debounce/knob settings',
              ]
                .filter(Boolean)
                .map((x) => `, ${x}`)
                .join('')}
              {connected ? '?' : '.'}
            </p>
            <div className="actions">
              <button className="danger" onClick={restore} disabled={!connected || !!api.busy} title={!connected ? 'Connect your MK75 to restore' : undefined}>
                Restore to keyboard
              </button>
              <button onClick={() => setPending(null)}>Cancel</button>
            </div>
          </div>
        )}
        {snap && (
          <details>
            <summary>Raw blocks</summary>
            <pre className="mono small">
              {`profile  (83/03 b6) ${toHex(snap.profile).slice(0, 96)}…\nmatrix   (84/04 d4) ${toHex(snap.matrix).slice(0, 96)}…\nrgbTable (88/08 b8) ${toHex(snap.rgbTable).slice(0, 96)}…`}
            </pre>
          </details>
        )}
      </section>

      <section className="card">
        <header className="card-h">
          <h2>HID log</h2>
          <div className="row">
            <button onClick={() => window.dispatchEvent(new Event('mk75:report'))}>Report an Issue</button>
            <button onClick={api.refresh} disabled={!connected || !!api.busy}>
              Re-read device
            </button>
          </div>
        </header>
        <div className="log mono small" role="log">
          {log.length === 0 && <div className="muted">No traffic yet.</div>}
          {log
            .slice()
            .reverse()
            .map((l, i) => (
              <div key={i} className={`log-${l.dir}`}>
                <span className="muted">{new Date(l.t).toLocaleTimeString()}</span> {l.dir === 'out' ? '→' : l.dir === 'in' ? '←' : '•'} {l.text}
              </div>
            ))}
        </div>
      </section>
    </div>
  );
}
