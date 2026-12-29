/**
 * Zero-native-dependency active-window poller for Electron main (feature 09).
 * Only runs while per-app rules are enabled; falls back gracefully when OS tooling is unavailable.
 */
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');

const WIN_PS_SCRIPT = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Mk75Win {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
}
"@
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
while ($null -ne [Console]::In.ReadLine()) {
  try {
    $hwnd = [Mk75Win]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero) { Write-Output ""; continue }
    [uint32]$pidOut = 0
    [void][Mk75Win]::GetWindowThreadProcessId($hwnd, [ref]$pidOut)
    $sb = New-Object System.Text.StringBuilder 256
    [void][Mk75Win]::GetWindowText($hwnd, $sb, 256)
    $proc = ""
    try {
      $p = Get-Process -Id $pidOut -ErrorAction Stop
      $proc = $p.ProcessName + ".exe"
    } catch {}
    $out = @{ process = $proc; title = $sb.ToString() } | ConvertTo-Json -Compress
    Write-Output $out
  } catch {
    Write-Output ""
  }
}
`;

function createWinPoller() {
  let child = null;
  let pending = null;
  let buf = '';

  function ensureChild() {
    if (child && !child.killed) return child;
    try {
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', WIN_PS_SCRIPT], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
      buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let nl = buf.indexOf('\n');
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          const resolve = pending;
          pending = null;
          if (resolve) {
            try {
              const parsed = line ? JSON.parse(line) : null;
              resolve(parsed && typeof parsed.process === 'string' && parsed.process ? { process: parsed.process, title: String(parsed.title || '') } : null);
            } catch {
              resolve(null);
            }
          }
          nl = buf.indexOf('\n');
        }
      });
      child.on('exit', () => {
        child = null;
        if (pending) {
          const resolve = pending;
          pending = null;
          resolve(null);
        }
      });
      child.on('error', () => {
        child = null;
        if (pending) {
          const resolve = pending;
          pending = null;
          resolve(null);
        }
      });
      return child;
    } catch {
      child = null;
      return null;
    }
  }

  return {
    query() {
      const c = ensureChild();
      if (!c || !c.stdin.writable || pending) return Promise.resolve(null);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (pending === done) pending = null;
          resolve(null);
        }, 1200);
        const done = (val) => {
          clearTimeout(timer);
          resolve(val);
        };
        pending = done;
        try {
          c.stdin.write('\n');
        } catch {
          pending = null;
          clearTimeout(timer);
          resolve(null);
        }
      });
    },
    dispose() {
      if (pending) {
        const resolve = pending;
        pending = null;
        resolve(null);
      }
      if (child) {
        try {
          child.stdin.end();
        } catch {
          /* ignore */
        }
        try {
          child.kill();
        } catch {
          /* ignore */
        }
        child = null;
      }
    },
  };
}

function queryMac() {
  return new Promise((resolve) => {
    const script = 'tell application "System Events" to get name of first application process whose frontmost is true';
    execFile('osascript', ['-e', script], { timeout: 1000 }, (err, stdout) => {
      if (err) return resolve(null);
      const name = String(stdout || '').trim();
      resolve(name ? { process: name, title: '' } : null);
    });
  });
}

function queryLinux() {
  return new Promise((resolve) => {
    execFile('xdotool', ['getactivewindow', 'getwindowpid'], { timeout: 1000 }, (err, stdout) => {
      if (err) return resolve(null);
      const pid = String(stdout || '').trim();
      if (!/^\d+$/.test(pid)) return resolve(null);
      let proc = '';
      try {
        proc = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
      } catch {
        return resolve(null);
      }
      if (!proc) return resolve(null);
      execFile('xdotool', ['getactivewindow', 'getwindowname'], { timeout: 500 }, (_e2, titleOut) => {
        resolve({ process: proc, title: String(titleOut || '').trim() });
      });
    });
  });
}

function createActiveAppWatcher(onApp, intervalMs = 1500) {
  let timer = null;
  let running = false;
  let inFlight = false;
  let lastKey = '';
  const winPoller = process.platform === 'win32' ? createWinPoller() : null;

  async function pollOnce() {
    if (!running || inFlight) return;
    inFlight = true;
    try {
      let info = null;
      if (winPoller) info = await winPoller.query();
      else if (process.platform === 'darwin') info = await queryMac();
      else if (process.platform === 'linux') info = await queryLinux();
      if (!running || !info) return;
      const key = `${info.process}\0${info.title}`;
      if (key !== lastKey) {
        lastKey = key;
        onApp(info);
      }
    } catch {
      /* ignore transient OS query failures */
    } finally {
      inFlight = false;
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      lastKey = '';
      void pollOnce();
      timer = setInterval(() => void pollOnce(), intervalMs);
    },
    stop() {
      running = false;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      winPoller?.dispose();
    },
  };
}

module.exports = { createActiveAppWatcher };
