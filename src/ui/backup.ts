/**
 * Backup file: the keyboard's blocks (lighting profile, key matrix, palette, side lights on layout B boards) plus the
 * browser-only data (macros, saved profiles, custom effects). Restore follows the vendor write order.
 */
import type { KeyboardSettings, Mk75Device, SideLights } from '../protocol/device';
import { buildLedMatrix, CUSTOM_MODE_INDEX, parseProfile, type RGB } from '../protocol/lighting';
import { PAGE_LEN, PROFILE_LEN } from '../protocol/mk75';
import { writeFnLayerIfChanged, writeSettingsIfChanged, writeSideLightsIfChanged } from './applyProfile';
import { parseAppRules, type AppRulesSettings } from '../protocol/appRules';
import { parseBatteryLog, serializeLog } from '../protocol/batteryStats';
import { parseEcoSettings, type EcoSettings } from '../protocol/eco';
import { parseSettings, type GameModeSettings } from '../protocol/gameMode';
import { appRulesStore } from './appRulesStore';
import { batteryStore } from './batteryStore';
import { ecoStore } from './ecoStore';
import { effectStore, isEffectList } from './effectStore';
import { gameModeStore } from './gameModeStore';
import { liveStore } from './liveStore';
import { keymapProfileStore, validateKeymapProfile, type KeymapProfile } from './keymapProfileStore';
import { isMacroState, macroStore } from './macroStore';
import { loadPerKey, perKeyMap, savePerKey } from './perKeyStore';
import { parseKeyboardSettings, parsePerKeyRecord, parseSideLights, profileStore, validateProfile, type Profile } from './profileStore';
import { withMacroCodes } from './saveKeys';
import type { DeviceSnapshot } from './useDevice';

const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const fromHexStr = (s: string) => new Uint8Array((s.match(/../g) ?? []).map((h) => parseInt(h, 16)));

export interface BackupFile {
  format: 'mk75-driver-backup';
  version: 1;
  created: string;
  profile: string;
  keyMatrix: string;
  rgbTable: string;
  /** Side light bars (layout B boards only; older backups and other boards don't have it). */
  sideLights?: Partial<SideLights>;
  /** Fn layer (keymap layer 1, 1024-byte wired view) on layout B boards. */
  fnLayer?: string;
  /** Keyboard settings (debounce level & knob mode) on layout B boards. */
  settings?: Partial<KeyboardSettings>;
  /** Per-key Self-define colours saved in the browser (or read back on supported boards). */
  perKey?: Record<number, RGB>;
  /** Macro library + assignments (kept in the browser; the keyboard can't send them back). */
  macros?: ReturnType<typeof macroStore.get>;
  /** Saved profiles (browser only). */
  profiles?: Profile[];
  /** Saved keymap-only profiles (browser only). */
  keymapProfiles?: KeymapProfile[];
  /** Custom live effects (browser only). */
  effects?: ReturnType<typeof effectStore.get>;
  /**
   * Game mode setups (browser only; not whether it's on: the restored key map decides that). Backups made before
   * setups hold the fixed options instead; parseBackup turns those into one setup.
   */
  gameMode?: GameModeSettings;
  /** Battery history (browser only). Restoring merges it into what the browser already has. */
  battery?: ReturnType<typeof serializeLog>;
  /** Eco mode settings (browser only; active record is dropped on restore, like Game mode). */
  eco?: EcoSettings;
  /** Desktop per-app switching rules (optional). */
  appRules?: AppRulesSettings;
}

export interface BackupExtras {
  fnLayer?: Uint8Array;
  settings?: Partial<KeyboardSettings>;
  perKey?: Record<number, RGB>;
}

export function buildBackup(snap: DeviceSnapshot, sideLights?: SideLights, extras: BackupExtras = {}): BackupFile {
  const perKey = extras.perKey ?? loadPerKey();
  return {
    format: 'mk75-driver-backup',
    version: 1,
    created: new Date().toISOString(),
    profile: toHex(snap.profile),
    keyMatrix: toHex(snap.matrix),
    rgbTable: toHex(snap.rgbTable),
    ...(sideLights ? { sideLights: { ...sideLights } } : {}),
    ...(extras.fnLayer ? { fnLayer: toHex(extras.fnLayer) } : {}),
    ...(extras.settings ? { settings: { ...extras.settings } } : {}),
    ...(Object.keys(perKey).length ? { perKey } : {}),
    macros: macroStore.get(),
    profiles: profileStore.get().profiles,
    keymapProfiles: keymapProfileStore.get().profiles,
    effects: effectStore.get(),
    gameMode: gameModeStore.settings(),
    battery: serializeLog(batteryStore.get().log),
    eco: ecoStore.settings(),
    ...(appRulesStore.get().rules.length ? { appRules: appRulesStore.settings() } : {}),
  };
}

/** Parse and check a backup file. Throws before anything is written or replaced if any part is damaged. */
export function parseBackup(text: string): BackupFile {
  const b = JSON.parse(text) as BackupFile;
  if (!b || b.format !== 'mk75-driver-backup') throw new Error('Not a Lingbao MK75 Driver backup file');
  if (typeof b.profile !== 'string' || typeof b.keyMatrix !== 'string' || typeof b.rgbTable !== 'string') throw new Error('Backup file is truncated or corrupted');
  if (fromHexStr(b.profile).length !== PROFILE_LEN || fromHexStr(b.keyMatrix).length !== PAGE_LEN || fromHexStr(b.rgbTable).length !== PAGE_LEN)
    throw new Error('Backup file is truncated or corrupted');
  if (b.macros !== undefined && !isMacroState(b.macros)) throw new Error('Backup macros are damaged');
  if (b.effects !== undefined && !isEffectList(b.effects)) throw new Error('Backup effects are damaged');
  if (b.profiles !== undefined) {
    if (!Array.isArray(b.profiles)) throw new Error('Backup profiles are damaged');
    b.profiles = b.profiles.map(validateProfile);
  }
  if (b.keymapProfiles !== undefined) {
    if (!Array.isArray(b.keymapProfiles)) throw new Error('Backup keymap profiles are damaged');
    b.keymapProfiles = b.keymapProfiles.map(validateKeymapProfile);
  }
  if (b.sideLights !== undefined) {
    const s = parseSideLights(b.sideLights);
    if (!s) throw new Error('Backup side lights are damaged');
    b.sideLights = s;
  }
  if (b.fnLayer !== undefined && (typeof b.fnLayer !== 'string' || fromHexStr(b.fnLayer).length !== PAGE_LEN)) {
    throw new Error('Backup Fn layer is damaged');
  }
  if (b.settings !== undefined) {
    const s = parseKeyboardSettings(b.settings);
    if (!s) throw new Error('Backup keyboard settings are damaged');
    b.settings = s;
  }
  if (b.perKey !== undefined) {
    const pk = parsePerKeyRecord(b.perKey);
    if (!pk) throw new Error('Backup per-key colours are damaged');
    b.perKey = pk;
  }
  if (b.gameMode !== undefined) {
    const g = parseSettings(b.gameMode);
    if (!g) throw new Error('Backup game mode settings are damaged');
    b.gameMode = g;
  }
  if (b.battery !== undefined && !parseBatteryLog(b.battery)) throw new Error('Backup battery history is damaged');
  if (b.eco !== undefined) {
    const e = parseEcoSettings(b.eco);
    if (!e) throw new Error('Backup eco mode settings are damaged');
    b.eco = e;
  }
  if (b.appRules !== undefined) {
    const r = parseAppRules(b.appRules);
    if (!r) throw new Error('Backup per-app switching rules are damaged');
    b.appRules = r;
  }
  return b;
}

/**
 * Restore a parsed backup: browser data, then the keyboard in vendor order (palette → macro pages → key matrix →
 * profile), then the side lights. Returns the keyboard's state read back and notes for anything skipped.
 */
export async function restoreBackup(dev: Mk75Device, snap: DeviceSnapshot, b: BackupFile): Promise<{ snap: DeviceSnapshot; notes: string[] }> {
  const { matrix, plan } = withMacroCodes(fromHexStr(b.keyMatrix), dev.caps.macros, snap.matrix, b.macros ?? macroStore.get());
  await dev.checkKeyMatrix?.(matrix);
  const notes: string[] = [];
  if (b.macros) macroStore.replaceAll(b.macros);
  if (b.perKey) savePerKey(b.perKey);
  if (b.effects?.length) effectStore.replaceAll(b.effects);
  if (b.profiles?.length) profileStore.replaceAll(b.profiles);
  if (b.keymapProfiles?.length) keymapProfileStore.replaceAll(b.keymapProfiles);
  // The restored key map replaces whatever an active game mode changed: keep (or take) the setups, drop the record.
  gameModeStore.restoreSettings(b.gameMode);
  ecoStore.restoreSettings(b.eco);
  appRulesStore.restoreSettings(b.appRules);
  const history = parseBatteryLog(b.battery);
  if (history) batteryStore.mergeHistory(history);
  await dev.writeRgbTable(fromHexStr(b.rgbTable));
  // Macro pages first (ids are re-planned deterministically in key order), then base key matrix and Fn layer.
  if (plan.pages.length) {
    await dev.writeMacroPages(plan.pages);
  }
  await dev.writeKeyMatrix(matrix);
  if (b.fnLayer && (await writeFnLayerIfChanged(dev, fromHexStr(b.fnLayer))) === 'unsupported') {
    notes.push('The Fn layer in the backup was skipped: this connection has no Fn-layer control.');
  }
  const profileBytes = fromHexStr(b.profile);
  if (b.perKey && Object.keys(b.perKey).length && parseProfile(profileBytes).activeIndex === CUSTOM_MODE_INDEX) {
    await dev.writeLedMatrix(buildLedMatrix(perKeyMap(b.perKey)));
  }
  liveStore.stopSilently();
  await dev.writeProfile(profileBytes);
  if (b.sideLights && (await writeSideLightsIfChanged(dev, b.sideLights)) === 'unsupported') {
    notes.push('The side lights in the backup were skipped: this connection has no side-light control.');
  }
  if (b.settings && (await writeSettingsIfChanged(dev, b.settings)) === 'unsupported') {
    notes.push('The debounce/knob settings in the backup were skipped: this connection has no settings control.');
  }
  return { snap: { profile: await dev.readProfile(), matrix: await dev.readKeyMatrix(), rgbTable: await dev.readRgbTable() }, notes };
}
