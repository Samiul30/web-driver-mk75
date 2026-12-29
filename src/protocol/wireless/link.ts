/**
 * Request/ack engine for the wireless protocol, modelled on the vendor SendData/ReadData:
 *  - writes: 14-byte chunks, 15 ms before each packet (10 ms for live 0x88/0x8E), wait for an ack
 *    with the same cmd (1.5 s), retry each packet up to 5x on busy/timeout; no ack for 0x88/0x8E/0x06.
 *  - reads: one request packet, then collect `total` reply packets. The vendor waits 1 s per packet and makes
 *    3 attempts. We keep packets across attempts and continue while attempts bring new ones (Bluetooth drops input
 *    reports, issues #32/#35/#50), so we also stop waiting sooner once a burst has ended: 1 s for the first packet,
 *    150 ms between packets, with varied retry delays and periodic settle pauses to break repeating drop patterns.
 */
import { checksum, chunk, parsePacket, PKT_DATA, PKT_LEN, type Packet } from './packet';

export interface ReportIO {
  /** Send an output report; `body` = 19 bytes after the report ID. */
  send(reportId: number, body: Uint8Array): Promise<void>;
  /** Subscribe to input reports (body after the report ID). Returns an unsubscribe function. */
  onInput(cb: (reportId: number, body: Uint8Array) => void): () => void;
  /** True if `device` is the WebHID handle backing this link (used to filter disconnect events). */
  owns?(device: HIDDevice): boolean;
  close(): Promise<void>;
  readonly name: string;
}

export interface LinkTiming {
  pace: number;
  livePace: number;
  ackMs: number;
  readMs: number;
  gapMs?: number;
  /** Base delay before retrying a failed read attempt (default 100 ms, or 0 when `pace === 0`). */
  retryMs?: number;
  /** Quiet time to drain trailing packets when a multi-packet read finishes mid-burst (default 45 ms, or 0 when `pace === 0`). */
  drainMs?: number;
}

const sleep = (ms: number) => (ms > 0 ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve());

/**
 * Most attempts per read. The vendor makes 3, but over Bluetooth each attempt delivers only about half the packets
 * (issue #35: up to 8 attempts for the 35-packet palette; issue #50: up to 14 attempts for 0x44 when drop parity
 * repeats), so a read needs enough attempts to break out of repeating drop patterns and fill every gap.
 */
const READ_ATTEMPTS = 24;
/** A read with no packets yet gives up after this many attempts in a row that brought none (the vendor's 3). */
const READ_STALE_ATTEMPTS = 3;
/**
 * Once part of the reply has arrived, the keyboard is clearly answering, so a missing packet gets more tries:
 * in issue #50 (Bluetooth, Linux) 0x49 and 0x44 repeatedly dropped the same indices for 8–11 attempts in a row
 * before the missing packets arrived.
 */
const READ_STALE_PARTIAL = 16;

/** Non-periodic retry offsets (ms at baseMs = 100) so consecutive retries don't lock onto the 7.5 ms BLE interval. */
const PHASE_OFFSETS = [0, 19, 41, 67, 89];

/**
 * Pause before the next attempt of a read.
 *
 * In issue #50, fixed-interval retries (~435 ms = 58 × 7.5 ms BLE connection intervals) repeatedly filled the
 * keyboard's BLE TX buffer identically and dropped the same packet indices (5, 7, 9 on 0x44; 5 or 30 on 0x49),
 * whereas retries after a ~1 s quiet gap recovered those indices 60–80% of the time. Partial reads therefore vary
 * their short retry spacing and insert longer settle pauses every 3rd consecutive no-progress attempt.
 */
export function readRetryDelay(attempt: number, stale: number, partial: boolean, baseMs: number): number {
  if (baseMs <= 0) return 0;
  if (!partial) return baseMs;
  if (stale > 0 && stale % 3 === 0) {
    const mult = stale === 3 ? 5 : stale === 6 ? 8 : 10;
    return Math.round(baseMs * mult + (((stale * 7) % 29) * baseMs) / 100);
  }
  return Math.round(baseMs + (PHASE_OFFSETS[attempt % PHASE_OFFSETS.length] * baseMs) / 100);
}

export class LinkError extends Error {}

export class WirelessLink {
  private queue: Promise<unknown> = Promise.resolve();
  private waiters: ((p: Packet) => boolean)[] = [];
  private unsub: () => void;
  /** Incoming reports ignored because they were truncated, invalid (0xFF), or failed the checksum check. */
  badChecksums = 0;

  constructor(
    readonly io: ReportIO,
    readonly reportId: number,
    private log?: (dir: 'out' | 'in', body: Uint8Array) => void,
    /**
     * `readMs`: wait for the first reply packet. `gapMs`: wait for each later one. Issue #35 (Bluetooth) measured
     * at most 30 ms between delivered packets and 160 ms per whole reply; issue #50 measured at most 43 ms across
     * 6,800+ packets (median 8 ms); issue #31 (2.4 GHz) at most 6 ms. Ending an attempt early costs one more request,
     * never data, because packets are kept across attempts.
     */
    private timing: LinkTiming = {
      pace: 15,
      livePace: 10,
      ackMs: 1500,
      readMs: 1000,
      gapMs: 150,
      retryMs: 100,
      drainMs: 45,
    },
  ) {
    this.unsub = io.onInput((id, body) => {
      // 0xFF marks an invalid wireless report in the vendor protocol; count and drop it.
      if (id === 0xff) {
        this.badChecksums++;
        return;
      }
      // The same HID interface can expose other input reports. Ignore anything outside the
      // configuration route (0x15 Combo receivers may also answer on 0x13).
      if (id !== reportId && id !== 0x13) return;
      this.log?.('in', body);
      // Verify packet framing and wire checksum before merging into a read block that may later be written to flash.
      if (body.length < PKT_LEN || checksum(id, body) !== body[18]) {
        this.badChecksums++;
        return;
      }
      const p = parsePacket(body);
      this.waiters = this.waiters.filter((w) => !w(p));
    });
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Wait for the next packet matching `cmd` (and `index` when given). */
  private next(cmd: number, ms: number, index?: number): Promise<Packet> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== h);
        reject(new LinkError(`timeout waiting for 0x${cmd.toString(16)}`));
      }, ms);
      const h = (p: Packet) => {
        if (p.cmd !== cmd || (index !== undefined && !p.busy && p.index !== index)) return false;
        clearTimeout(t);
        resolve(p);
        return true;
      };
      this.waiters.push(h);
    });
  }

  private async sendBody(body: Uint8Array) {
    if (!(body[0] & 0x80)) this.log?.('out', body); // don't flood the log with live frames
    await this.io.send(this.reportId, body);
  }

  write(cmd: number, sub: number, payload: Uint8Array) {
    return this.exclusive(async () => {
      const live = (cmd & 0x80) !== 0;
      const noAck = live || cmd === 0x06;
      for (const body of chunk(this.reportId, cmd, sub, payload)) {
        for (let attempt = 0; ; attempt++) {
          await sleep(live ? this.timing.livePace : this.timing.pace);
          const ack = noAck ? null : this.next(cmd, this.timing.ackMs, body[2]);
          ack?.catch(() => undefined); // a failed send must not leave an unhandled rejection behind
          await this.sendBody(body);
          if (!ack) break;
          try {
            const p = await ack;
            if (!p.busy) break;
          } catch {
            /* timeout → retry */
          }
          if (attempt >= 4) throw new LinkError(`no ack for cmd 0x${cmd.toString(16)} packet ${body[2]}`);
        }
      }
    });
  }

  /**
   * Collect reply packets for `cmd` into `got` (keyed by index) until packets 0..total-1 are all there.
   * `got` may already hold packets from an earlier attempt of the same read; only the gaps are waited for.
   */
  private collect(
    cmd: number,
    ms: number,
    gapMs: number,
    got: Map<number, Packet>,
  ): Promise<{ packets: Packet[]; lastIndex: number; total: number }> {
    return new Promise((resolve, reject) => {
      let timer = setTimeout(fail, ms);
      function fail() {
        remove();
        reject(new LinkError(`timeout reading 0x${cmd.toString(16)} (${got.size} packets)`));
      }
      const remove = () => (this.waiters = this.waiters.filter((w) => w !== h));
      const h = (p: Packet) => {
        if (p.cmd !== cmd) return false;
        if (p.busy) {
          clearTimeout(timer);
          reject(new LinkError('device busy'));
          return true;
        }
        const total = Math.max(1, p.total);
        // A different packet count means a different reply (e.g. a short one): never mix the two.
        if ([...got.values()].some((q) => Math.max(1, q.total) !== total)) got.clear();
        if (p.index < total) got.set(p.index, p);
        clearTimeout(timer);
        if (got.size >= total) {
          resolve({ packets: [...got.values()].sort((a, b) => a.index - b.index), lastIndex: p.index, total });
          return true;
        }
        timer = setTimeout(fail, gapMs); // the rest of the burst follows within milliseconds
        return false;
      };
      this.waiters.push(h);
    });
  }

  /**
   * Wait briefly for trailing packets of an already-complete multi-packet burst to finish arriving so the next
   * command is not sent while the keyboard is still transmitting over Bluetooth (issue #50).
   */
  private drain(cmd: number, total: number, quietMs: number, maxMs: number): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(quietTimer);
        clearTimeout(maxTimer);
        resolve();
      };
      const onTimeout = () => {
        this.waiters = this.waiters.filter((w) => w !== h);
        finish();
      };
      let quietTimer = setTimeout(onTimeout, quietMs);
      const maxTimer = setTimeout(onTimeout, maxMs);
      const h = (p: Packet) => {
        if (p.cmd !== cmd) return false;
        if (p.index >= total - 1) {
          finish();
          return true;
        }
        clearTimeout(quietTimer);
        quietTimer = setTimeout(onTimeout, quietMs);
        return false;
      };
      this.waiters.push(h);
    });
  }

  /**
   * `min`: fewest bytes that count as a whole reply (2.4 GHz receivers never send the last bytes of some blocks).
   *
   * Bluetooth drops some input reports, and a packet that is lost on one attempt may be lost on many attempts in a
   * row when fixed-interval retries phase-lock onto the BLE connection interval (issues #32, #50). The block does
   * not change between attempts, so packets are kept across attempts and each resend only has to fill the gaps.
   * Attempts continue while they bring new packets, up to READ_ATTEMPTS; a partly received reply tolerates
   * READ_STALE_PARTIAL attempts in a row with nothing new (varying delay and pausing longer every 3rd stale try),
   * while a silent reply still stops after READ_STALE_ATTEMPTS.
   */
  read(cmd: number, sub: number, len: number, min = len) {
    return this.exclusive(async () => {
      const got = new Map<number, Packet>();
      let lastErr: unknown;
      const retryMs = this.timing.retryMs ?? (this.timing.pace === 0 ? 0 : 100);
      const drainMs = this.timing.drainMs ?? (this.timing.pace === 0 ? 0 : 45);
      for (
        let attempt = 0, stale = 0;
        attempt < READ_ATTEMPTS && stale < (got.size > 0 ? READ_STALE_PARTIAL : READ_STALE_ATTEMPTS);
        attempt++
      ) {
        const before = got.size;
        try {
          const { readMs, gapMs = readMs } = this.timing;
          const replies = this.collect(cmd, readMs, Math.min(gapMs, readMs), got);
          replies.catch(() => undefined);
          await sleep(this.timing.pace);
          await this.sendBody(chunk(this.reportId, cmd, sub, new Uint8Array(0))[0]);
          const res = await replies;
          if (drainMs > 0 && res.total > 1 && res.lastIndex < res.total - 1) {
            await this.drain(cmd, res.total, drainMs, Math.min(200, drainMs * 5));
          }
          const out = new Uint8Array(len);
          let filled = 0;
          for (const p of res.packets) {
            out.set(p.data.subarray(0, Math.max(0, len - filled)), filled);
            filled += p.data.length;
          }
          // A short config block would be zero-padded and written back on the next save. Small status replies
          // (online, battery) may legitimately carry fewer bytes than asked, so only blocks are checked.
          if (len > PKT_DATA && filled < min) {
            got.clear(); // ask again from scratch
            throw new LinkError(`short reply for 0x${cmd.toString(16)}: ${filled} of ${len} bytes`);
          }
          return out;
        } catch (e) {
          lastErr = e;
          stale = got.size > before ? 0 : stale + 1;
          const limit = got.size > 0 ? READ_STALE_PARTIAL : READ_STALE_ATTEMPTS;
          if (attempt + 1 < READ_ATTEMPTS && stale < limit) {
            const delay = readRetryDelay(attempt, stale, got.size > 0, retryMs);
            if (delay > 0) await sleep(delay);
          }
        }
      }
      throw new LinkError(`read 0x${cmd.toString(16)} failed: ${String(lastErr)}`);
    });
  }

  async close() {
    this.unsub();
    await this.io.close();
  }
}
