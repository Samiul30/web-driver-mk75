import { fromHex, hex } from '../protocol/lighting';
import { MUSIC_MODES, RT_MODES } from '../protocol/live';
import { SCREEN_MODES } from '../protocol/screenSync';
import { EffectDesigner } from './EffectDesigner';
import { Keyboard } from './Keyboard';
import { canAutoResumeKind, liveStore, useLive, useLivePreview, type LiveSource } from './liveStore';
import type { DeviceApi } from './useDevice';

export function LiveTab({ api }: { api: DeviceApi }) {
  const { dev, snap } = api;
  const live = useLive();
  const preview = useLivePreview();
  const desktopPlatform = typeof window !== 'undefined' ? window.mk75Desktop?.platform ?? null : null;

  if (!dev || !snap) {
    return (
      <div className="stack">
        <section className="card">
          <header className="card-h">
            <h2>Custom live effects</h2>
            <span className="muted small">offline designer</span>
          </header>
          <p className="muted small">Connect your MK75 to stream live effects. You can still build and save custom effects in this browser offline.</p>
          <EffectDesigner selectedId={live.customId} onSelect={(customId) => liveStore.patch({ customId })} />
        </section>
      </div>
    );
  }
  if (!dev.canStream) {
    return (
      <section className="card">
        <h2>Live effects</h2>
        <p className="muted">This connection doesn't expose the MK75 live-lighting channel (HID report 0x08). Connect the keyboard by USB cable.</p>
      </section>
    );
  }

  return (
    <div className="stack">
      <section className="card">
        <header className="card-h">
          <h2>Live preview</h2>
          <span className="muted small" title={live.running ? "Frames the keyboard already shows aren't sent again" : undefined}>
            {live.running
              ? `streaming · ${live.fps} fps${live.ecoThrottled ? ' (eco)' : ''} · ${live.sentFps} sent/s`
              : live.ecoPausedAt !== null
                ? `paused by eco mode (battery ${live.ecoPausedAt}%)`
                : 'stopped'}
            {live.running && live.kind === 'signals' && live.signal === 'timer' && live.timerLeft ? ` · ${live.timerLeft}` : ''}
          </span>
        </header>
        <Keyboard selected={new Set()} onSelect={() => {}} fill={(k) => (live.running ? preview.get(k.index) : undefined)} />
        <div className="actions">
          {live.running ? (
            <button className="primary rec" onClick={() => void liveStore.stop(api)}>
              ■ Stop
            </button>
          ) : (
            <button
              className="primary"
              onClick={() => liveStore.start(api)}
              disabled={!!api.busy || (live.kind === 'music' && !live.audioLabel) || (live.kind === 'screen' && !live.screenLabel)}
            >
              {live.ecoPausedAt !== null ? '▶ Resume anyway' : '▶ Start'}
            </button>
          )}
          <span className="hint">
            Live lighting keeps running while you browse other tabs or the Guide. Stopping (or clicking Stop in the top bar) restores your saved effect.
          </span>
        </div>
        {desktopPlatform !== null && (
          <label className="chk" style={{ marginTop: 10 }}>
            <input type="checkbox" checked={live.autoResume} onChange={(e) => liveStore.setAutoResume(e.target.checked)} />
            Resume live effect on startup / reconnect
            {!canAutoResumeKind(live.kind, desktopPlatform) && (
              <span className="muted small"> (applies to Real-time, Signals, Custom{desktopPlatform === 'win32' ? ', and Music' : ''})</span>
            )}
          </label>
        )}
      </section>

      <div className="panel-grid">
        <section className="card">
          <div className="seg" role="tablist">
            <button role="tab" aria-selected={live.kind === 'effects'} className={live.kind === 'effects' ? 'on' : ''} onClick={() => liveStore.patch({ kind: 'effects' })}>
              Real-time effects
            </button>
            <button role="tab" aria-selected={live.kind === 'music'} className={live.kind === 'music' ? 'on' : ''} onClick={() => liveStore.patch({ kind: 'music' })}>
              Music
            </button>
            <button role="tab" aria-selected={live.kind === 'screen'} className={live.kind === 'screen' ? 'on' : ''} onClick={() => liveStore.patch({ kind: 'screen' })}>
              Screen sync
            </button>
            <button role="tab" aria-selected={live.kind === 'signals'} className={live.kind === 'signals' ? 'on' : ''} onClick={() => liveStore.patch({ kind: 'signals' })}>
              Signals
            </button>
            <button role="tab" aria-selected={live.kind === 'custom'} className={live.kind === 'custom' ? 'on' : ''} onClick={() => liveStore.patch({ kind: 'custom' })}>
              Custom
            </button>
          </div>
          {live.kind === 'custom' ? (
            <EffectDesigner selectedId={live.customId} onSelect={(customId) => liveStore.patch({ customId })} />
          ) : live.kind === 'signals' ? (
            <>
              <div className="modes">
                {(
                  [
                    ['timer', 'Timer (F-row progress)'],
                    ['clock', 'Clock'],
                    ['battery', 'Laptop battery'],
                  ] as const
                ).map(([id, name]) => (
                  <button key={id} className={`mode${live.signal === id ? ' on' : ''}`} onClick={() => liveStore.patch({ signal: id })} aria-pressed={live.signal === id}>
                    {name}
                  </button>
                ))}
              </div>
              {live.signal === 'timer' && (
                <label className="chk">
                  Minutes{' '}
                  <input
                    type="number"
                    min={1}
                    max={180}
                    value={live.timerMin}
                    onChange={(e) => liveStore.patch({ timerMin: Math.max(1, Number(e.target.value)) })}
                    style={{ width: 70 }}
                  />
                  <span className="hint">The F-row fills up; the board flashes and a notification appears when time's up. Start restarts the timer.</span>
                </label>
              )}
              {live.signal === 'clock' && <p className="hint">Hours light the number row (1–12), each F-key is 5 minutes, Esc pulses every second.</p>}
              {live.signal === 'battery' && (
                <p className="hint">
                  {live.battery ? `Battery ${Math.round(live.battery.level * 100)}%${live.battery.charging ? ' · charging' : ''}. ` : 'Battery level is not available in this browser. '}
                  The number row shows this computer's battery (not the keyboard's).
                </p>
              )}
            </>
          ) : live.kind === 'screen' ? (
            <>
              <div className="row">
                <button onClick={() => void liveStore.startScreen(api)}>Share screen / window / tab…</button>
                {live.screenLabel && <span className="pill ok">{live.screenLabel}</span>}
              </div>
              <p className="hint">The keyboard follows the colours of what you share, like ambient TV lighting. Nothing leaves this computer.</p>
              <div className="modes">
                {SCREEN_MODES.map((m) => (
                  <button key={m.id} className={`mode${live.screenMode === m.id ? ' on' : ''}`} onClick={() => liveStore.patch({ screenMode: m.id })} aria-pressed={live.screenMode === m.id}>
                    {m.name}
                  </button>
                ))}
              </div>
              <Slider label="Smooth" min={0} max={0.9} step={0.05} value={live.screenSmooth} onChange={(screenSmooth) => liveStore.patch({ screenSmooth })} fmt={(v) => `${Math.round(v * 100)}%`} />
              <Slider label="Saturation" min={0.5} max={2.5} step={0.05} value={live.saturation} onChange={(saturation) => liveStore.patch({ saturation })} fmt={(v) => `${v.toFixed(2)}×`} />
            </>
          ) : live.kind === 'effects' ? (
            <>
              <div className="modes">
                {RT_MODES.map((m) => (
                  <button key={m} className={`mode${live.rtMode === m ? ' on' : ''}`} onClick={() => liveStore.patch({ rtMode: m })} aria-pressed={live.rtMode === m}>
                    {m}
                  </button>
                ))}
              </div>
              {live.rtMode === 'Follow' && <p className="hint">Follow lights the keys you press while this page is focused.</p>}
              <Slider label="Speed" min={0.25} max={3} step={0.05} value={live.speed} onChange={(speed) => liveStore.patch({ speed })} fmt={(v) => `${v.toFixed(2)}×`} />
            </>
          ) : (
            <>
              <div className="row">
                <button onClick={() => void liveStore.startAudio('system', api)}>Share system / tab audio…</button>
                <button onClick={() => void liveStore.startAudio('mic', api)}>Use microphone</button>
                {live.audioLabel && <span className="pill ok">{live.audioLabel}</span>}
              </div>
              <p className="hint">
                Browsers can't read system audio directly. Use "Share system audio" (Windows/ChromeOS) or share a tab with audio, or use a microphone.
              </p>
              <div className="modes">
                {MUSIC_MODES.map((m) => (
                  <button key={m} className={`mode${live.musicMode === m ? ' on' : ''}`} onClick={() => liveStore.patch({ musicMode: m })} aria-pressed={live.musicMode === m}>
                    {m}
                  </button>
                ))}
              </div>
              <label className="chk">
                <input type="checkbox" checked={live.autoGain} onChange={(e) => liveStore.patch({ autoGain: e.target.checked })} /> Auto gain
              </label>
              {!live.autoGain && (
                <Slider label="Gain" min={0.2} max={6} step={0.1} value={live.gain} onChange={(gain) => liveStore.patch({ gain })} fmt={(v) => `${v.toFixed(1)}×`} />
              )}
              <Slider label="Smooth" min={0} max={0.9} step={0.05} value={live.smooth} onChange={(smooth) => liveStore.patch({ smooth })} fmt={(v) => `${Math.round(v * 100)}%`} />
            </>
          )}
        </section>

        <section className="card">
          <h2>Colour</h2>
          {live.kind === 'screen' || live.kind === 'custom' ? (
            <p className="muted small">{live.kind === 'screen' ? 'Colours come from the shared screen.' : 'Colours are set per layer in the designer.'}</p>
          ) : (
            <>
              <div className="seg">
                {(['rainbow', 'solid', 'perkey'] as LiveSource[]).map((s) => (
                  <button key={s} className={live.source === s ? 'on' : ''} onClick={() => liveStore.patch({ source: s })}>
                    {s === 'rainbow' ? 'Rainbow' : s === 'solid' ? 'Single colour' : 'Per-key colours'}
                  </button>
                ))}
              </div>
              {live.source !== 'rainbow' && (
                <div className="row">
                  <input type="color" value={live.color} onChange={(e) => liveStore.patch({ color: e.target.value })} aria-label="Effect colour" className="color-big" />
                  <span className="muted small">{live.source === 'perkey' ? 'Used for keys without a per-key colour' : hex(fromHex(live.color))}</span>
                </div>
              )}
              {live.source === 'perkey' && <p className="hint">Uses the layout from the Per-key RGB tab.</p>}
            </>
          )}
          <Slider label="Brightness" min={0.1} max={1} step={0.05} value={live.brightness} onChange={(brightness) => liveStore.patch({ brightness })} fmt={(v) => `${Math.round(v * 100)}%`} />
        </section>
      </div>
    </div>
  );
}

function Slider(p: { label: string; min: number; max: number; step: number; value: number; onChange: (v: number) => void; fmt: (v: number) => string }) {
  return (
    <label className="field">
      <span className="field-l">
        {p.label} <b>{p.fmt(p.value)}</b>
      </span>
      <input type="range" min={p.min} max={p.max} step={p.step} value={p.value} onChange={(e) => p.onChange(Number(e.target.value))} />
    </label>
  );
}
