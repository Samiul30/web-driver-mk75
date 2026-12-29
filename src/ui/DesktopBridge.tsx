/**
 * Mounted once in App: bridges the web UI to Electron's `window.mk75Desktop` preload API (feature 09).
 * Renders nothing and performs no work in normal web browsers where `window.mk75Desktop` is undefined.
 */
import { useEffect, useRef } from 'react';
import { createAppSwitchMachine, type AppSwitchAction } from '../protocol/appRules';
import { connectionLabel } from '../protocol/device';
import type { DesktopActiveApp, DesktopTrayAction } from '../env';
import type { Battery } from './battery';
import { applyProfile } from './applyProfile';
import { appRulesStore, useAppRules, useWatchDemand } from './appRulesStore';
import { deviceGameModeStatus, gameModeStore, selectedSetup, turnGameModeOff, turnGameModeOn, useGameMode } from './gameModeStore';
import { liveStore, useLive, useLiveHeader } from './liveStore';
import { profileStore, useProfiles } from './profileStore';
import type { DeviceApi } from './useDevice';

export function DesktopBridge({ api, battery }: { api: DeviceApi; battery: Battery | null }) {
  const desktop = typeof window !== 'undefined' ? window.mk75Desktop : undefined;
  const gameMode = useGameMode();
  const { profiles, activeId } = useProfiles();
  const liveHeader = useLiveHeader();
  const live = useLive();
  const appRules = useAppRules();
  const watchDemand = useWatchDemand();

  const apiRef = useRef(api);
  apiRef.current = api;
  const appRulesRef = useRef(appRules);
  appRulesRef.current = appRules;

  const machineRef = useRef(createAppSwitchMachine());
  const lastAppRef = useRef<DesktopActiveApp | null>(null);
  const dwellTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevProfileBeforeAutoRef = useRef<string | null>(null);
  const autoSwitchingRef = useRef(false);

  // 1. Push tray tooltip & menu state whenever relevant device/store state changes.
  useEffect(() => {
    if (!desktop) return;
    const gmStatus = deviceGameModeStatus(api.dev, api.snap, gameMode);
    const gmActive = gmStatus.status !== 'off';
    const setup = selectedSetup(gameMode);
    const batteryLabel = battery ? `${battery.level}%${battery.charging ? ' · charging' : ''}` : undefined;
    desktop.updateTray({
      connected: Boolean(api.dev),
      connection: api.dev ? connectionLabel(api.dev.connection).short : undefined,
      battery: batteryLabel,
      gameMode: {
        active: gmActive,
        name: gmActive ? (gameMode.activeName ?? setup.name) : setup.name,
        blocked: gmStatus.blocked,
      },
      profiles: profiles.map((p) => ({ id: p.id, name: p.name, active: p.id === activeId })),
      live: {
        running: liveHeader.running,
        label: liveHeader.running ? liveHeader.label : liveStore.activeLabel(),
        canResume: liveStore.canResume(api),
      },
    });
  }, [desktop, api.dev, api.snap, battery, gameMode, profiles, activeId, liveHeader, live.kind, live.rtMode, live.musicMode, live.signal, live.customId, live.audioLabel, live.screenLabel]);

  // 2. Handle tray menu clicks.
  useEffect(() => {
    if (!desktop) return;
    const applyById = async (id: string, manual: boolean) => {
      const a = apiRef.current;
      if (!a.dev || !a.snap || a.busy) return;
      const p = profileStore.get().profiles.find((x) => x.id === id);
      if (!p) return;
      if (manual) appRulesStore.notifyManualOverride();
      await a.run(`Applying "${p.name}"`, async () => {
        const res = await applyProfile(a.dev!, a.snap!, p);
        a.setSnap(res.snap);
        profileStore.setActive(p.id);
        a.push({
          dir: 'info',
          text: `${manual ? 'Tray' : 'Auto-switch'}: applied "${p.name}" (${res.wrote.length ? `wrote ${res.wrote.join(', ')}` : 'already up to date'})`,
        });
      });
    };

    const onAction = (action: DesktopTrayAction) => {
      const a = apiRef.current;
      if (!a.dev || !a.snap || a.busy) return;
      if (action.type === 'toggle-game-mode') {
        const gm = gameModeStore.get();
        const { status, blocked } = deviceGameModeStatus(a.dev, a.snap, gm);
        if (blocked) return;
        appRulesStore.notifyManualOverride();
        void (status !== 'off' ? turnGameModeOff(a) : turnGameModeOn(a));
      } else if (action.type === 'apply-profile') {
        void applyById(action.id, true);
      } else if (action.type === 'stop-live') {
        void liveStore.stop(a);
      } else if (action.type === 'resume-live') {
        void liveStore.resume(a);
      }
    };

    return desktop.onTrayAction(onAction);
  }, [desktop]);

  // 3. Enable/disable the OS active-window poller only when needed.
  useEffect(() => {
    if (!desktop) return;
    const hasEnabledRule = appRules.enabled && appRules.rules.some((r) => r.enabled);
    desktop.setWatchApps(hasEnabledRule || watchDemand);
    return () => desktop.setWatchApps(false);
  }, [desktop, appRules.enabled, appRules.rules, watchDemand]);

  // 4. Reset state machine on device disconnect; listen for manual UI overrides.
  useEffect(() => {
    if (!api.dev) {
      machineRef.current.reset();
      prevProfileBeforeAutoRef.current = null;
      if (dwellTimerRef.current) {
        clearTimeout(dwellTimerRef.current);
        dwellTimerRef.current = null;
      }
    }
  }, [api.dev]);

  useEffect(() => {
    if (!desktop) return;
    return appRulesStore.onManualOverride(() => {
      if (autoSwitchingRef.current) return;
      machineRef.current.notifyManualOverride();
      prevProfileBeforeAutoRef.current = null;
    });
  }, [desktop]);

  // 5. Observe foreground apps and run debounced per-app switches safely.
  useEffect(() => {
    if (!desktop) return;

    const executeAction = async (act: AppSwitchAction) => {
      const a = apiRef.current;
      if (!a.dev || !a.snap || a.busy) return;
      autoSwitchingRef.current = true;
      try {
        if (act.type === 'apply') {
          const { target } = act.rule;
          if (target.kind === 'gameMode') {
            const gm = gameModeStore.get();
            const setup = gm.setups.find((s) => s.id === target.setupId);
            if (!setup) return;
            const { status, blocked } = deviceGameModeStatus(a.dev, a.snap, gm);
            if (blocked) return;
            if (status !== 'off') {
              if (gm.activeName === setup.name && gm.selected === setup.id) return;
              await turnGameModeOff(a);
            }
            gameModeStore.select(setup.id);
            await turnGameModeOn(apiRef.current);
          } else {
            const pState = profileStore.get();
            const p = pState.profiles.find((x) => x.id === target.profileId);
            if (!p || pState.activeId === p.id) return;
            if (act.rule.restoreOnBlur && prevProfileBeforeAutoRef.current === null && pState.activeId) {
              prevProfileBeforeAutoRef.current = pState.activeId;
            }
            const cur = apiRef.current;
            if (!cur.dev || !cur.snap) return;
            await cur.run(`Auto-switching to "${p.name}"`, async () => {
              const res = await applyProfile(cur.dev!, cur.snap!, p);
              cur.setSnap(res.snap);
              profileStore.setActive(p.id);
              cur.push({
                dir: 'info',
                text: `Auto-switch (${act.rule.process}): "${p.name}" (${res.wrote.length ? `wrote ${res.wrote.join(', ')}` : 'already up to date'})`,
              });
            });
          }
        } else if (act.type === 'restore') {
          const { target } = act.fromRule;
          if (target.kind === 'gameMode') {
            const gm = gameModeStore.get();
            const { status, blocked } = deviceGameModeStatus(a.dev, a.snap, gm);
            if (!blocked && status !== 'off') await turnGameModeOff(a);
          } else {
            const prevId = prevProfileBeforeAutoRef.current;
            prevProfileBeforeAutoRef.current = null;
            if (!prevId) return;
            const pState = profileStore.get();
            if (pState.activeId === prevId) return;
            const prev = pState.profiles.find((x) => x.id === prevId);
            if (!prev) return;
            const cur = apiRef.current;
            if (!cur.dev || !cur.snap) return;
            await cur.run(`Restoring "${prev.name}"`, async () => {
              const res = await applyProfile(cur.dev!, cur.snap!, prev);
              cur.setSnap(res.snap);
              profileStore.setActive(prev.id);
              cur.push({ dir: 'info', text: `Auto-switch restored "${prev.name}"` });
            });
          }
        }
      } finally {
        autoSwitchingRef.current = false;
      }
    };

    const evaluate = (app: DesktopActiveApp | null) => {
      if (dwellTimerRef.current) {
        clearTimeout(dwellTimerRef.current);
        dwellTimerRef.current = null;
      }
      const settings = appRulesRef.current;
      const now = Date.now();
      const act = machineRef.current.observe(app, settings, now);
      if (act) {
        void executeAction(act);
        return;
      }
      const waitMs = machineRef.current.pendingDelayMs(settings, now);
      if (waitMs !== null) {
        dwellTimerRef.current = setTimeout(() => {
          dwellTimerRef.current = null;
          evaluate(lastAppRef.current);
        }, waitMs + 25);
      }
    };

    const off = desktop.onActiveApp((app) => {
      lastAppRef.current = app;
      appRulesStore.setLastSeenApp(app);
      evaluate(app);
    });

    return () => {
      off();
      if (dwellTimerRef.current) {
        clearTimeout(dwellTimerRef.current);
        dwellTimerRef.current = null;
      }
    };
  }, [desktop]);

  return null;
}
