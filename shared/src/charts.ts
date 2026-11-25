/**
 * Dependency-free SVG charts shared by the dashboard and the HTML report.
 * Colors come from CSS custom properties (CHART_CSS) so light and dark are separate, validated
 * steps. Palette slots 1-4 of the reference palette (blue, orange, aqua, yellow) were checked
 * with the palette validator in both modes: all adjacent-pair gates pass; aqua and yellow sit
 * below 3:1 on the light surface, so every chart carries a legend, direct labels and a data table.
 */

/** Stable color per entity (never by rank). Unknown ids take the next free slot. */
export const PROVIDER_SLOT: Record<string, number> = { openai: 1, gemini: 2, sarvam: 3, mock: 4 };

export const slotOf = (id: string, fallbackIndex = 0): number =>
  PROVIDER_SLOT[id] ?? (fallbackIndex % 4) + 1;

/** Wrap charts in an element with class "viz-root" and include this CSS once. */
export const CHART_CSS = `
.viz-root {
  color-scheme: light;
  --surface-1: #fcfcfb; --text-primary: #0b0b0b; --text-secondary: #52514e; --text-muted: #898781;
  --grid: #e1e0d9; --axis: #c3c2b7;
  --series-1: #2a78d6; --series-2: #eb6834; --series-3: #1baf7a; --series-4: #eda100;
}
@media (prefers-color-scheme: dark) {
  :root:where(:not([data-theme="light"])) .viz-root {
    color-scheme: dark;
    --surface-1: #1a1a19; --text-primary: #f0efec; --text-secondary: #c3c2b7; --text-muted: #898781;
    --grid: #2c2c2a; --axis: #383835;
    --series-1: #3987e5; --series-2: #d95926; --series-3: #199e70; --series-4: #c98500;
  }
}
:root[data-theme="dark"] .viz-root {
  color-scheme: dark;
  --surface-1: #1a1a19; --text-primary: #f0efec; --text-secondary: #c3c2b7; --text-muted: #898781;
  --grid: #2c2c2a; --axis: #383835;
  --series-1: #3987e5; --series-2: #d95926; --series-3: #199e70; --series-4: #c98500;
}
.viz-root svg { max-width: 100%; height: auto; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
.viz-root .t1 { fill: var(--text-primary); font-size: 12px; }
.viz-root .t2 { fill: var(--text-secondary); font-size: 11.5px; }
.viz-root .tm { fill: var(--text-muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.viz-root .grid { stroke: var(--grid); stroke-width: 1; }
.viz-root .axis { stroke: var(--axis); stroke-width: 1; }
.viz-root .s1 { fill: var(--series-1); } .viz-root .s2 { fill: var(--series-2); }
.viz-root .s3 { fill: var(--series-3); } .viz-root .s4 { fill: var(--series-4); }
.viz-root .k1 { stroke: var(--series-1); } .viz-root .k2 { stroke: var(--series-2); }
.viz-root .k3 { stroke: var(--series-3); } .viz-root .k4 { stroke: var(--series-4); }
.viz-root .gap { stroke: var(--surface-1); stroke-width: 2; }
.viz-root .whisker { stroke-width: 2; fill: none; }
.viz-root .median { stroke: var(--surface-1); stroke-width: 2; }
`;

export const escapeXml = (s: string): string =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );

export function quantile(sorted: number[], q: number): number {
  if (sorted.length === 1) return sorted[0]!;
  const idx = q * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (idx - lo);
}

/** A "nice" axis maximum and step covering `max`. */
export function niceScale(max: number, ticks = 5): { max: number; step: number } {
  if (!(max > 0)) return { max: 1, step: 0.2 };
  const raw = max / ticks;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const norm = raw / mag;
  const step = (norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 5 ? 5 : 10) * mag;
  return { max: Math.ceil(max / step) * step, step };
}

export interface BoxSeries {
  id: string;
  label: string;
  values: number[];
}

function legend(items: { id: string; label: string }[], x: number, y: number): string {
  if (items.length < 2) return '';
  let cx = x;
  return items
    .map((it, i) => {
      const g = `<g transform="translate(${cx},${y})"><rect class="s${slotOf(it.id, i)}" width="10" height="10" rx="2"/><text class="t2" x="15" y="9">${escapeXml(it.label)}</text></g>`;
      cx += 15 + it.label.length * 6.6 + 18;
      return g;
    })
    .join('');
}

const f = (n: number) => Number(n.toFixed(2));

/** Horizontal box plots: whiskers p5 to p95, box q1 to q3, median tick. For latency distributions. */
export function boxPlotSvg(
  series: BoxSeries[],
  opts: { unit?: string; width?: number; title?: string } = {},
): string {
  const unit = opts.unit ?? 'ms';
  const width = opts.width ?? 720;
  const rows = series
    .filter((s) => s.values.length > 0)
    .map((s) => ({ ...s, sorted: [...s.values].sort((a, b) => a - b) }));
  if (rows.length === 0) {
    return `<svg role="img" aria-label="${escapeXml(opts.title ?? 'chart')}: no data" viewBox="0 0 ${width} 60"><text class="t2" x="0" y="30">No data yet</text></svg>`;
  }
  const left = 150;
  const right = 170;
  const top = 34;
  const rowH = 38;
  const plotW = width - left - right;
  const maxVal = Math.max(...rows.map((r) => quantile(r.sorted, 0.95)));
  const { max, step } = niceScale(maxVal * 1.05, 5);
  const x = (v: number) => left + (Math.min(v, max) / max) * plotW;
  const height = top + rows.length * rowH + 28;

  const grid: string[] = [];
  for (let v = 0; v <= max + 1e-9; v += step) {
    grid.push(
      `<line class="grid" x1="${f(x(v))}" x2="${f(x(v))}" y1="${top - 6}" y2="${top + rows.length * rowH}"/>` +
        `<text class="tm" x="${f(x(v))}" y="${top + rows.length * rowH + 16}" text-anchor="middle">${Math.round(v)}</text>`,
    );
  }
  const body = rows
    .map((r, i) => {
      const slot = slotOf(r.id, i);
      const [p5, q1, med, q3, p95] = [0.05, 0.25, 0.5, 0.75, 0.95].map((q) =>
        quantile(r.sorted, q),
      ) as [number, number, number, number, number];
      const cy = top + i * rowH + rowH / 2;
      const tip = `${r.label}: median ${Math.round(med)} ${unit}, q1 ${Math.round(q1)}, q3 ${Math.round(q3)}, p5 ${Math.round(p5)}, p95 ${Math.round(p95)}, n=${r.values.length}`;
      return (
        `<g><title>${escapeXml(tip)}</title>` +
        `<text class="t1" x="0" y="${cy + 4}">${escapeXml(r.label)}</text>` +
        `<line class="whisker k${slot}" x1="${f(x(p5))}" x2="${f(x(p95))}" y1="${cy}" y2="${cy}"/>` +
        `<rect class="s${slot}" x="${f(x(q1))}" y="${cy - 8}" width="${f(Math.max(2, x(q3) - x(q1)))}" height="16" rx="3"/>` +
        `<line class="median" x1="${f(x(med))}" x2="${f(x(med))}" y1="${cy - 8}" y2="${cy + 8}"/>` +
        `<text class="t2" x="${width - right + 12}" y="${cy + 4}">median ${Math.round(med)} ${unit} · n=${r.values.length}</text></g>`
      );
    })
    .join('');
  const label = opts.title ?? 'Distribution';
  return (
    `<svg role="img" aria-label="${escapeXml(label)}" viewBox="0 0 ${width} ${height}" width="${width}">` +
    `<title>${escapeXml(label)}</title>${legend(rows, 0, 0)}${grid.join('')}` +
    `<line class="axis" x1="${left}" x2="${left}" y1="${top - 6}" y2="${top + rows.length * rowH}"/>${body}</svg>`
  );
}

export interface BarSeries {
  id: string;
  label: string;
  values: (number | null)[];
}

/** Right-end-rounded bar anchored on the baseline at `x0`. */
function barPath(x0: number, y: number, w: number, h: number): string {
  const r = Math.min(3, w, h / 2);
  if (w <= 0) return '';
  return `M${f(x0)},${f(y)}H${f(x0 + w - r)}a${r},${r} 0 0 1 ${r},${r}V${f(y + h - r)}a${r},${r} 0 0 1 -${r},${r}H${f(x0)}Z`;
}

/** Horizontal grouped bars: one row per category, one thin bar per series. Missing values are skipped. */
export function groupedBarsSvg(
  categories: string[],
  series: BarSeries[],
  opts: { max?: number; unit?: string; width?: number; title?: string } = {},
): string {
  const width = opts.width ?? 720;
  const present = series.filter((s) => s.values.some((v) => v != null));
  const cats = categories.filter((_, ci) => present.some((s) => s.values[ci] != null));
  const label = opts.title ?? 'Scores';
  if (present.length === 0 || cats.length === 0) {
    return `<svg role="img" aria-label="${escapeXml(label)}: no data" viewBox="0 0 ${width} 60"><text class="t2" x="0" y="30">No data yet</text></svg>`;
  }
  const left = 190;
  const right = 24;
  const top = 34;
  const barH = 9;
  const gap = 2;
  const groupH = present.length * (barH + gap) + 12;
  const plotW = width - left - right;
  const maxVal = Math.max(
    ...present.flatMap((s) => s.values.filter((v): v is number => v != null)),
  );
  const { max, step } = opts.max
    ? { max: opts.max, step: opts.max / 5 }
    : niceScale(maxVal * 1.05, 5);
  const x = (v: number) => (Math.min(v, max) / max) * plotW;
  const height = top + cats.length * groupH + 28;

  const grid: string[] = [];
  for (let v = 0; v <= max + 1e-9; v += step) {
    const gx = left + x(v);
    grid.push(
      `<line class="grid" x1="${f(gx)}" x2="${f(gx)}" y1="${top - 6}" y2="${top + cats.length * groupH}"/>` +
        `<text class="tm" x="${f(gx)}" y="${top + cats.length * groupH + 16}" text-anchor="middle">${Number(v.toFixed(2))}</text>`,
    );
  }
  const body = cats
    .map((c, gi) => {
      const ci = categories.indexOf(c);
      const gy = top + gi * groupH + 4;
      const bars = present
        .map((s, si) => {
          const v = s.values[ci];
          if (v == null) return '';
          const y = gy + si * (barH + gap);
          const unit = opts.unit ?? '';
          return `<path class="s${slotOf(s.id, si)} gap" d="${barPath(left, y, Math.max(2, x(v)), barH)}"><title>${escapeXml(`${s.label} · ${c}: ${Number(v.toFixed(2))}${unit}`)}</title></path>`;
        })
        .join('');
      return `<text class="t1" x="0" y="${gy + (present.length * (barH + gap)) / 2 + 3}">${escapeXml(c.length > 28 ? `${c.slice(0, 27)}…` : c)}</text>${bars}`;
    })
    .join('');
  return (
    `<svg role="img" aria-label="${escapeXml(label)}" viewBox="0 0 ${width} ${height}" width="${width}">` +
    `<title>${escapeXml(label)}</title>${legend(present, 0, 0)}${grid.join('')}` +
    `<line class="axis" x1="${left}" x2="${left}" y1="${top - 6}" y2="${top + cats.length * groupH}"/>${body}</svg>`
  );
}
