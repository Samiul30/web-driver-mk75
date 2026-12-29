export interface DesktopActiveApp {
  process: string;
  title: string;
}

export interface DesktopTrayState {
  connected: boolean;
  connection?: string;
  battery?: string;
  gameMode?: { active: boolean; name: string; blocked?: boolean };
  profiles: { id: string; name: string; active: boolean }[];
  live?: { running: boolean; label: string; canResume?: boolean };
}

export type DesktopTrayAction =
  | { type: 'toggle-game-mode' }
  | { type: 'apply-profile'; id: string }
  | { type: 'stop-live' }
  | { type: 'resume-live' };

export interface Mk75DesktopBridge {
  platform: string;
  updateTray(state: DesktopTrayState): void;
  setWatchApps(enabled: boolean): void;
  onTrayAction(cb: (action: DesktopTrayAction) => void): () => void;
  onActiveApp(cb: (app: DesktopActiveApp) => void): () => void;
}

declare global {
  /** Injected by vite.config.ts (package.json version). */
  const __APP_VERSION__: string;

  interface Window {
    mk75Desktop?: Mk75DesktopBridge;
  }
}

export {};
