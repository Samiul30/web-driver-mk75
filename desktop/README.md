# MK75 Driver desktop app

The website in a small tray app (Electron), so live effects and music sync keep running with no browser open.
Same code as the website: `main.cjs` serves `../dist` and exposes a narrow `contextIsolation: true` preload bridge
(`preload.cjs`) for the capabilities a browser tab can't provide.

```bash
cd desktop
npm install
npm start          # builds the website, then opens the app
npm run smoke      # builds, loads the page hidden, prints a self-check and quits (exit 0 = OK)
npm run dist       # installer in release/ (Windows NSIS / macOS dmg, unsigned)
```

## What it adds over the website
- **Rich tray icon & battery tooltip:** hover the tray icon to see the active connection and keyboard battery %.
  Right-click to toggle **Game mode**, switch **Profiles**, **Stop/Resume** live effects, pick **Connection priority**,
  toggle **Start at login** (starts hidden), or **Quit**. Closing the window hides it to the tray.
- **Per-app automatic switching:** map process names (e.g. `valorant-win64-shipping.exe`, `code.exe`) to a Game mode
  setup or saved Profile in the Profiles or Game mode tabs, with a configurable dwell timer (2 s default) and optional
  restore-on-blur. Uses zero native C++ dependencies (Win32 foreground query on Windows, `osascript` on macOS,
  `xdotool` on Linux with graceful fallback).
- **Opt-in live effect auto-resume:** enable **Resume live effect on startup / reconnect** on the Live effects tab to
  automatically restart prompt-free modes (Real-time effects, Signals, Custom, and Windows loopback Music) after login
  or replugging the keyboard.
- **Smarter HID device selection:** prefers the wired USB cable (`258A:010C`, vendor usage page `0xFF00`) over the
  2.4 GHz receiver (`3554:FA09`) over Bluetooth (`3554:FA07`), with a tray override if both cable and dongle are
  plugged in.
- **No background slow-down:** the window isn't throttled while hidden.
- **Music sync without the share dialog:** system audio is captured directly on Windows.

## Limits
- macOS: no system-audio capture yet (needs ScreenCaptureKit audio or a virtual audio device).
- Linux (Wayland): active-window detection requires `xdotool` under X11/XWayland; when unavailable, per-app switching
  stays idle gracefully.
- Unsigned: Windows SmartScreen and macOS Gatekeeper warn on first launch.

Running from a VS Code extension host? It sets `ELECTRON_RUN_AS_NODE=1`, which turns Electron into plain Node;
unset it first.
