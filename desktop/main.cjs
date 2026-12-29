/**
 * MK75 Driver desktop app: the web app (../dist) in a tray app, so live effects and music sync keep running
 * with no browser open. Same code as the website; this file only adds what a browser tab can't do.
 */
const { app, BrowserWindow, Menu, Tray, desktopCapturer, ipcMain, nativeImage, net, protocol, session, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createActiveAppWatcher } = require('./activeApp.cjs');
const { pickBestHidDevice } = require('./hidSelect.cjs');

const WEB = app.isPackaged ? path.join(process.resourcesPath, 'web') : path.join(__dirname, '..', 'dist');
const ORIGIN = 'app://mk75';
const SMOKE = process.argv.includes('--smoke'); // `npm run smoke`: load the page, print a self-check, quit

const HID_PREFS = [
  ['auto', 'Auto (USB > 2.4 GHz > Bluetooth)'],
  ['usb', 'Prefer USB cable'],
  ['receiver', 'Prefer 2.4 GHz receiver'],
  ['bluetooth', 'Prefer Bluetooth'],
];

let win = null;
let tray = null;
let quitting = false;
let hidPreference = 'auto';
let trayState = { connected: false, profiles: [] };
let appWatcher = null;

// WebHID needs a secure context, so serve dist/ from a privileged scheme instead of file://.
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, serviceWorkers: true } }]);

const primary = app.requestSingleInstanceLock();
if (!primary) app.quit();
app.on('second-instance', () => show());
app.on('activate', () => show());
app.on('before-quit', () => {
  quitting = true;
  appWatcher?.stop();
});

function prefsPath() {
  return path.join(app.getPath('userData'), 'desktop-prefs.json');
}

function loadPrefs() {
  try {
    const raw = JSON.parse(fs.readFileSync(prefsPath(), 'utf8'));
    if (HID_PREFS.some(([id]) => id === raw?.hidPreference)) hidPreference = raw.hidPreference;
  } catch {
    /* first launch or unreadable prefs */
  }
}

function savePrefs() {
  try {
    fs.writeFileSync(prefsPath(), JSON.stringify({ hidPreference }, null, 2));
  } catch {
    /* ignore storage errors */
  }
}

function show() {
  if (!win) return;
  win.show();
  win.focus();
}

function sendTrayAction(action) {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('mk75:tray-action', action);
}

function serve() {
  protocol.handle('app', (req) => {
    const { pathname } = new URL(req.url);
    const file = path.join(WEB, decodeURIComponent(pathname === '/' ? '/index.html' : pathname));
    if (!file.startsWith(WEB + path.sep)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
}

function isOurs(url) {
  return typeof url === 'string' && url.startsWith(ORIGIN);
}

function permissions() {
  const ses = session.defaultSession;
  // Only our own page is ever loaded; it asks for MK75 filters only. Grant it HID, notifications and capture.
  ses.setPermissionCheckHandler((_wc, _perm, origin) => isOurs(origin));
  ses.setPermissionRequestHandler((wc, _perm, cb) => cb(isOurs(wc.getURL())));
  ses.setDevicePermissionHandler((d) => d.deviceType === 'hid' && isOurs(d.origin));
  // Prefer wired 258A:010C (usagePage 0xFF00) > 2.4 GHz 3554:FA09 > Bluetooth 3554:FA07, with tray override.
  ses.on('select-hid-device', (e, details, cb) => {
    e.preventDefault();
    const chosen = pickBestHidDevice(details.deviceList, hidPreference);
    cb(chosen?.deviceId ?? '');
  });
  // Music / screen sync: answer getDisplayMedia with the main screen and system audio, no share dialog.
  // shortcut: audio loopback is Windows-only here; macOS needs ScreenCaptureKit audio or a virtual device.
  ses.setDisplayMediaRequestHandler((req, cb) => {
    desktopCapturer.getSources({ types: ['screen'] }).then(
      ([screen]) => cb(screen ? { video: screen, audio: req.audioRequested && process.platform === 'win32' ? 'loopback' : undefined } : {}),
      () => cb({}), // no screen: the page gets a normal "permission denied" instead of hanging
    );
  });
}

function createWindow(visible) {
  win = new BrowserWindow({
    width: 1200,
    height: 820,
    show: visible,
    title: 'MK75 Driver',
    icon: path.join(WEB, 'icon-512.png'),
    autoHideMenuBar: true,
    webPreferences: {
      backgroundThrottling: false, // live effects must not slow down while hidden
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault(); // closing hides to the tray; Quit is in the tray menu
    win.hide();
  });
  const external = (url) => /^https:\/\//.test(url) && void shell.openExternal(url);
  win.webContents.setWindowOpenHandler(({ url }) => {
    external(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith(ORIGIN)) return;
    e.preventDefault();
    external(url);
  });
  void win.loadURL(`${ORIGIN}/`);
}

function refreshTray() {
  if (!tray) return;
  const parts = ['MK75 Driver'];
  if (trayState.connected) {
    if (trayState.connection) parts.push(trayState.connection);
    if (trayState.battery) parts.push(`Battery ${trayState.battery}`);
  } else {
    parts.push('Disconnected');
  }
  tray.setToolTip(parts.join(' · '));

  const template = [
    { label: 'Open MK75 Driver', click: show },
    {
      label: trayState.connected
        ? `Connected${trayState.connection ? ` (${trayState.connection})` : ''}${trayState.battery ? ` · ${trayState.battery}` : ''}`
        : 'Keyboard disconnected',
      enabled: false,
    },
    { type: 'separator' },
  ];

  if (trayState.connected) {
    const gm = trayState.gameMode;
    if (gm) {
      template.push({
        label: gm.active ? `Game mode: ${gm.name || 'On'}` : `Game mode (${gm.name || 'Default'})`,
        type: 'checkbox',
        checked: Boolean(gm.active),
        enabled: !gm.blocked,
        click: () => sendTrayAction({ type: 'toggle-game-mode' }),
      });
    }

    const profiles = Array.isArray(trayState.profiles) ? trayState.profiles : [];
    if (profiles.length > 0) {
      template.push({
        label: 'Profiles',
        submenu: profiles.map((p) => ({
          label: String(p.name || 'Profile'),
          type: 'radio',
          checked: Boolean(p.active),
          click: () => sendTrayAction({ type: 'apply-profile', id: String(p.id) }),
        })),
      });
    }

    const live = trayState.live;
    if (live?.running) {
      template.push({
        label: `Stop live effect${live.label ? ` (${live.label})` : ''}`,
        click: () => sendTrayAction({ type: 'stop-live' }),
      });
    } else if (live?.canResume) {
      template.push({
        label: `Resume live effect${live.label ? ` (${live.label})` : ''}`,
        click: () => sendTrayAction({ type: 'resume-live' }),
      });
    }

    template.push({ type: 'separator' });
  }

  template.push(
    {
      label: 'Connection priority',
      submenu: HID_PREFS.map(([id, label]) => ({
        label,
        type: 'radio',
        checked: hidPreference === id,
        click: () => {
          hidPreference = id;
          savePrefs();
          refreshTray();
        },
      })),
    },
    {
      label: 'Start at login',
      type: 'checkbox',
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked, args: ['--hidden'] }),
    },
    { type: 'separator' },
    { label: 'Quit', click: () => app.quit() },
  );

  tray.setContextMenu(Menu.buildFromTemplate(template));
}

function createTray() {
  tray = new Tray(nativeImage.createFromPath(path.join(WEB, 'icon-192.png')).resize({ width: 18, height: 18 }));
  refreshTray();
  tray.on('click', show);
}

function registerIpc() {
  appWatcher = createActiveAppWatcher((info) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send('mk75:active-app', info);
  }, 1500);

  ipcMain.on('mk75:update-tray', (event, next) => {
    if (!isOurs(event.senderFrame?.url ?? event.sender.getURL())) return;
    if (!next || typeof next !== 'object') return;
    trayState = {
      connected: Boolean(next.connected),
      connection: typeof next.connection === 'string' ? next.connection : undefined,
      battery: typeof next.battery === 'string' ? next.battery : undefined,
      gameMode: next.gameMode && typeof next.gameMode === 'object'
        ? {
            active: Boolean(next.gameMode.active),
            name: typeof next.gameMode.name === 'string' ? next.gameMode.name : '',
            blocked: Boolean(next.gameMode.blocked),
          }
        : undefined,
      profiles: Array.isArray(next.profiles)
        ? next.profiles
            .filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string')
            .slice(0, 30)
            .map((p) => ({ id: p.id, name: p.name, active: Boolean(p.active) }))
        : [],
      live: next.live && typeof next.live === 'object'
        ? {
            running: Boolean(next.live.running),
            label: typeof next.live.label === 'string' ? next.live.label : '',
            canResume: Boolean(next.live.canResume),
          }
        : undefined,
    };
    refreshTray();
  });

  ipcMain.on('mk75:watch-apps', (event, enabled) => {
    if (!isOurs(event.senderFrame?.url ?? event.sender.getURL())) return;
    if (enabled) appWatcher.start();
    else appWatcher.stop();
  });
}

async function smoke() {
  const timer = setTimeout(() => app.exit(1), 20_000);
  await new Promise((r) => win.webContents.once('did-finish-load', r));
  const r = await win.webContents.executeJavaScript(
    `({ origin: location.origin, secure: isSecureContext, hid: 'hid' in navigator, title: document.title, app: !!document.querySelector('.app'), desktop: !!window.mk75Desktop, isolated: typeof require === 'undefined' })`,
  );
  console.log(JSON.stringify(r));
  clearTimeout(timer);
  app.exit(r.secure && r.hid && r.app && r.desktop && r.isolated ? 0 : 1);
}

app.whenReady().then(() => {
  if (!primary) return; // a second launch only focuses the running app
  loadPrefs();
  serve();
  permissions();
  registerIpc();
  const hidden = SMOKE || process.argv.includes('--hidden') || app.getLoginItemSettings().wasOpenedAtLogin;
  createWindow(!hidden);
  if (SMOKE) return void smoke();
  createTray();
});
