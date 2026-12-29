/**
 * Pure HID device priority scoring for Electron's `select-hid-device` handler (feature 09).
 * Mirrors `scoreHidDevice` / `pickBestHidDevice` in `src/protocol/appRules.ts` in CommonJS for Electron main.
 */

const MK75_WIRED_VID = 0x258a;
const MK75_WIRED_PID = 0x010c;
const MK75_WIRELESS_VID = 0x3554;
const MK75_RECEIVER_PID = 0xfa09;
const MK75_BLUETOOTH_PID = 0xfa07;

function hasUsagePage(d, page) {
  if (!d) return false;
  if (d.usagePage === page) return true;
  return Array.isArray(d.collections) && d.collections.some((c) => c && c.usagePage === page);
}

function hidTransportKind(d) {
  if (!d) return 'other';
  if (d.vendorId === MK75_WIRED_VID && d.productId === MK75_WIRED_PID) return 'usb';
  if (d.vendorId === MK75_WIRELESS_VID && d.productId === MK75_RECEIVER_PID) return 'receiver';
  if (d.vendorId === MK75_WIRELESS_VID && d.productId === MK75_BLUETOOTH_PID) return 'bluetooth';
  return 'other';
}

function scoreHidDevice(d, preferred = 'auto') {
  const kind = hidTransportKind(d);
  let score = kind === 'usb' ? 300 : kind === 'receiver' ? 200 : kind === 'bluetooth' ? 100 : 10;
  if (preferred && preferred !== 'auto' && kind === preferred) score += 1000;
  if (kind === 'usb') {
    if (hasUsagePage(d, 0xff00)) score += 50;
    else if (hasUsagePage(d, 0xff02)) score += 20;
  } else if (kind === 'receiver' || kind === 'bluetooth') {
    if (hasUsagePage(d, 0xff02)) score += 50;
    else if (hasUsagePage(d, 0xff00)) score += 30;
  }
  return score;
}

function pickBestHidDevice(devices, preferred = 'auto') {
  let best;
  let bestScore = -Infinity;
  for (const d of devices || []) {
    const s = scoreHidDevice(d, preferred);
    if (s > bestScore) {
      bestScore = s;
      best = d;
    }
  }
  return best;
}

module.exports = {
  MK75_WIRED_VID,
  MK75_WIRED_PID,
  MK75_WIRELESS_VID,
  MK75_RECEIVER_PID,
  MK75_BLUETOOTH_PID,
  hidTransportKind,
  scoreHidDevice,
  pickBestHidDevice,
};
