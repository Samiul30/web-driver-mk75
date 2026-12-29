/**
 * Desktop-only per-app automatic Profile / Game mode switching card (feature 09).
 * Returns null in normal browsers (`!window.mk75Desktop`), so browser users never see unusable controls.
 */
import { useEffect, useState } from 'react';
import { MAX_APP_RULES, normalizeProcessName, type AppRuleTarget } from '../protocol/appRules';
import { appRulesStore, useAppRules, useLastSeenApp } from './appRulesStore';
import { useGameMode } from './gameModeStore';
import { useProfiles } from './profileStore';

const DWELL_OPTIONS = [
  { ms: 1000, label: '1 s' },
  { ms: 2000, label: '2 s (recommended)' },
  { ms: 3000, label: '3 s' },
  { ms: 5000, label: '5 s' },
];

export function AppRulesCard() {
  const desktop = typeof window !== 'undefined' ? window.mk75Desktop : undefined;
  const settings = useAppRules();
  const lastSeen = useLastSeenApp();
  const { setups } = useGameMode();
  const { profiles } = useProfiles();

  const [proc, setProc] = useState('');
  const [targetVal, setTargetVal] = useState('');
  const [restoreOnBlur, setRestoreOnBlur] = useState(true);

  useEffect(() => {
    if (!desktop) return;
    return appRulesStore.requestWatchDemand();
  }, [desktop]);

  if (!desktop) return null;

  const defaultTarget =
    targetVal ||
    (setups[0] ? `gm:${setups[0].id}` : profiles[0] ? `pf:${profiles[0].id}` : '');

  const parseTarget = (val: string): AppRuleTarget | null => {
    if (val.startsWith('gm:')) return { kind: 'gameMode', setupId: val.slice(3) };
    if (val.startsWith('pf:')) return { kind: 'profile', profileId: val.slice(3) };
    return null;
  };

  const describeTarget = (t: AppRuleTarget): string => {
    if (t.kind === 'gameMode') {
      const s = setups.find((x) => x.id === t.setupId);
      return `Game mode: ${s?.name ?? '(deleted setup)'}`;
    }
    const p = profiles.find((x) => x.id === t.profileId);
    return `Profile: ${p?.name ?? '(deleted profile)'}`;
  };

  const addRule = () => {
    const clean = proc.trim();
    const target = parseTarget(defaultTarget);
    if (!normalizeProcessName(clean) || !target) return;
    const ok = appRulesStore.upsertRule({
      id: Math.random().toString(36).slice(2, 10),
      process: clean,
      target,
      restoreOnBlur,
      enabled: true,
    });
    if (ok) setProc('');
  };

  return (
    <section className="card">
      <header className="card-h">
        <h2>Per-app automatic switching</h2>
        <span className="pill ok">Desktop app</span>
      </header>
      <p className="muted small">
        Automatically turn on a Game mode setup or apply a Profile when a specific application is focused. Switches wait for the
        dwell timer to skip brief alt-tab flicker and avoid unnecessary flash writes.
      </p>

      <div className="row">
        <label className="chk">
          <input type="checkbox" checked={settings.enabled} onChange={(e) => appRulesStore.setEnabled(e.target.checked)} /> Enable automatic per-app switching
        </label>
        <label className="row small">
          <span className="muted">Dwell delay</span>
          <select value={settings.dwellMs} onChange={(e) => appRulesStore.setDwellMs(Number(e.target.value))} aria-label="App switch dwell delay">
            {DWELL_OPTIONS.map((o) => (
              <option key={o.ms} value={o.ms}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        {lastSeen && (
          <span className="muted small">
            Focused: <code className="mono">{lastSeen.process}</code>
          </span>
        )}
      </div>

      <div className="app-rule-add">
        <input
          className="text-input"
          placeholder="Process name (e.g. valorant-win64-shipping.exe, code.exe)"
          value={proc}
          onChange={(e) => setProc(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && addRule()}
          aria-label="Process name"
        />
        {lastSeen && lastSeen.process && (
          <button type="button" onClick={() => setProc(lastSeen.process)} title={`Use currently detected process (${lastSeen.process})`}>
            Use detected
          </button>
        )}
        <select value={defaultTarget} onChange={(e) => setTargetVal(e.target.value)} aria-label="Target setup or profile">
          {setups.length > 0 && (
            <optgroup label="Game mode setups">
              {setups.map((s) => (
                <option key={s.id} value={`gm:${s.id}`}>
                  Game mode: {s.name || 'Untitled'}
                </option>
              ))}
            </optgroup>
          )}
          {profiles.length > 0 && (
            <optgroup label="Saved profiles">
              {profiles.map((p) => (
                <option key={p.id} value={`pf:${p.id}`}>
                  Profile: {p.name}
                </option>
              ))}
            </optgroup>
          )}
        </select>
        <label className="chk small">
          <input type="checkbox" checked={restoreOnBlur} onChange={(e) => setRestoreOnBlur(e.target.checked)} /> Restore when unfocused
        </label>
        <button
          className="primary"
          disabled={!normalizeProcessName(proc) || !defaultTarget || settings.rules.length >= MAX_APP_RULES}
          onClick={addRule}
        >
          Add rule
        </button>
      </div>

      {settings.rules.length === 0 ? (
        <p className="hint">No per-app rules yet. Add a process name above to switch automatically when that app stays focused.</p>
      ) : (
        <ul className="app-rule-list">
          {settings.rules.map((r) => (
            <li key={r.id} className={r.enabled ? '' : 'muted'}>
              <label className="chk">
                <input
                  type="checkbox"
                  checked={r.enabled}
                  onChange={(e) => appRulesStore.upsertRule({ ...r, enabled: e.target.checked })}
                  aria-label={`Enable rule for ${r.process}`}
                />
                <code className="mono">{r.process}</code>
              </label>
              <span className="pill small-pill">{describeTarget(r.target)}</span>
              <label className="chk small">
                <input
                  type="checkbox"
                  checked={r.restoreOnBlur}
                  onChange={(e) => appRulesStore.upsertRule({ ...r, restoreOnBlur: e.target.checked })}
                />
                Restore on blur
              </label>
              <button className="x-btn" aria-label={`Delete rule for ${r.process}`} onClick={() => appRulesStore.removeRule(r.id)}>
                ×
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
