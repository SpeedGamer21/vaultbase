import fs from 'node:fs';
import { Transform } from 'node:stream';

/** Bytes per second from a volume's "bandwidth_limit_mbps" (megabits), or 0 for unlimited. */
export const rateOf = (cfg) => Math.max(0, Number(cfg?.bandwidth_limit_mbps) || 0) * 125000;

/** Transform that delays chunks so the average throughput stays at or below `bytesPerSec`. */
export class Throttle extends Transform {
  constructor(bytesPerSec) {
    super({ highWaterMark: 256 * 1024 });
    this.rate = bytesPerSec; this.sent = 0; this.start = 0;
  }
  _transform(chunk, _enc, cb) {
    if (!this.rate) return cb(null, chunk);
    if (!this.start) this.start = Date.now();
    // Split big chunks so a single read cannot burst far over the limit.
    const slice = Math.max(16 * 1024, Math.floor(this.rate / 10));
    const parts = [];
    for (let i = 0; i < chunk.length; i += slice) parts.push(chunk.subarray(i, i + slice));
    const next = () => {
      const part = parts.shift();
      if (!part) return cb();
      this.sent += part.length;
      const due = this.start + (this.sent / this.rate) * 1000;
      const wait = due - Date.now();
      this.push(part);
      if (wait > 1) setTimeout(next, wait); else next();
    };
    next();
  }
}

/** Read stream of a file, throttled when the volume has an upload limit. */
export function uploadStream(file, cfg) {
  const src = fs.createReadStream(file, { highWaterMark: 1024 * 1024 });
  const rate = rateOf(cfg);
  if (!rate) return src;
  const t = new Throttle(rate);
  src.on('error', (e) => t.destroy(e));
  return src.pipe(t);
}

/** Sleep long enough that `bytes` sent since `startMs` respects the limit (for chunked uploaders). */
export async function pace(cfg, bytes, startMs) {
  const rate = rateOf(cfg);
  if (!rate) return;
  const wait = startMs + (bytes / rate) * 1000 - Date.now();
  if (wait > 1) await new Promise((r) => setTimeout(r, wait));
}
