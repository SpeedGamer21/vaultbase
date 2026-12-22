// Storage growth forecast: least-squares line through daily usage samples.

const DAY = 86400000;
const dayMs = (d) => Date.parse(d + 'T00:00:00Z');

/**
 * samples: [{day: 'YYYY-MM-DD', bytes}] (any order). Returns
 * { slope_per_day, intercept, last: {day, bytes}, projection: [{day, bytes}], days_to(limit) } or null with < 2 days.
 */
export function linearForecast(samples, { horizonDays = 30, windowDays = 30 } = {}) {
  const pts = [...samples].filter((s) => s && s.day && Number.isFinite(Number(s.bytes))).sort((a, b) => a.day.localeCompare(b.day));
  if (pts.length < 2) return null;
  const last = pts[pts.length - 1];
  const from = dayMs(last.day) - windowDays * DAY;
  const win = pts.filter((p) => dayMs(p.day) >= from);
  if (win.length < 2) return null;
  const x0 = dayMs(win[0].day);
  const xs = win.map((p) => (dayMs(p.day) - x0) / DAY), ys = win.map((p) => Number(p.bytes));
  const n = xs.length, mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  const slope = den ? num / den : 0;
  const intercept = my - slope * mx;
  const projection = [];
  // The trend comes from the fit, but the line starts at today's real usage so the chart has no jump.
  for (let i = 1; i <= horizonDays; i++) projection.push({ day: new Date(dayMs(last.day) + i * DAY).toISOString().slice(0, 10), bytes: Math.round(Math.max(0, Number(last.bytes) + slope * i)) });
  return {
    slope_per_day: slope, intercept, last: { day: last.day, bytes: Number(last.bytes) }, projection,
    /** Days from the last sample until `limit` bytes are reached (null when not growing or no limit). */
    days_to: (limit) => {
      if (!limit || slope <= 0) return null;
      const cur = Number(last.bytes);
      if (cur >= limit) return 0;
      return Math.ceil((limit - cur) / slope);
    },
  };
}

/**
 * Fallback when there are no stored samples yet: rebuild a daily series from the backups that still exist
 * (sizes summed by completion day, cumulative). Retention deletions are invisible here, so it is marked estimated.
 */
export function reconstructSeries(snapshots, days = 30, nowMs = Date.now()) {
  const byDay = new Map();
  for (const s of snapshots) { const d = String(s.created_at).slice(0, 10); byDay.set(d, (byDay.get(d) || 0) + Number(s.size || 0)); }
  const start = nowMs - (days - 1) * DAY;
  let acc = 0;
  for (const [d, b] of byDay) if (dayMs(d) < dayMs(new Date(start).toISOString().slice(0, 10))) acc += b;
  const out = [];
  for (let i = 0; i < days; i++) {
    const d = new Date(start + i * DAY).toISOString().slice(0, 10);
    acc += byDay.get(d) || 0;
    out.push({ day: d, bytes: acc });
  }
  return out;
}
