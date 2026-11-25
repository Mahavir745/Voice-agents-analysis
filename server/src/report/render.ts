import {
  CHART_CSS,
  RATING_CRITERIA,
  RATING_LABELS,
  boxPlotSvg,
  escapeXml,
  groupedBarsSvg,
  quantile,
  type HumanCell,
  type MetricsCell,
  type Recommendation,
  type ResultsPayload,
} from '@bakeoff/shared';

type Block =
  | { t: 'banner'; text: string }
  | { t: 'h'; level: 1 | 2 | 3; text: string }
  | { t: 'p'; text: string }
  | { t: 'ul'; items: string[] }
  | { t: 'table'; head: string[]; rows: string[][] }
  | { t: 'chart'; svg: string; caption: string };

const ms = (v: number | null) => (v == null ? '–' : `${Math.round(v)} ms`);
const pct = (v: number | null) => (v == null ? '–' : `${Math.round(v * 100)}%`);
const usd = (v: number | null) => (v == null ? '–' : `$${v < 0.01 ? v.toFixed(5) : v.toFixed(3)}`);
const score = (v: number | null) => (v == null ? '–' : v.toFixed(2));

const KIND: Record<string, string> = {
  'native-s2s': 'Native speech-to-speech',
  cascaded: 'Cascaded pipeline (STT, LLM, TTS)',
  mock: 'Mock (synthetic)',
};

function callText(r: Recommendation, label: (p: string) => string): string {
  if (r.status === 'winner') return `✔ ${label(r.winner!)}`;
  if (r.status === 'inconclusive') return `≈ No winner (nominally ${label(r.leader!)})`;
  return '– Not enough data';
}

function humanRow(c: HumanCell | undefined): string[] {
  if (!c || c.ratings === 0) return ['–', '–', '–', '–', '–', '–', '–', '–'];
  return [
    ...RATING_CRITERIA.map((k) => score(c.mean[k])),
    c.overallCi
      ? `${score(c.overallMean)} [${score(c.overallCi[0])}–${score(c.overallCi[1])}]`
      : score(c.overallMean),
    `${c.bestPicks} (${pct(c.bestRate)})`,
    `${c.ratings} / ${c.raters}${c.enough ? '' : ' (small n)'}`,
  ];
}

/** Content of the report as neutral blocks, rendered to Markdown or HTML. */
export function reportBlocks(p: ResultsPayload): Block[] {
  const label = (id: string) => p.providers.find((x) => x.id === id)?.label ?? id;
  const ids = p.providers.map((x) => x.id);
  const b: Block[] = [];

  if (p.synthetic) {
    b.push({
      t: 'banner',
      text: 'SYNTHETIC SAMPLE: every number in this report was synthetically generated to show the format. It is NOT a measurement of any real provider.',
    });
  }
  b.push({ t: 'h', level: 1, text: 'Speech-to-speech bake-off: report' });
  b.push({
    t: 'p',
    text: `Generated ${p.generatedAt.slice(0, 10)} · ${p.batchId ? `batch ${p.batchId.slice(0, 8)}` : 'all benchmark runs'} · ${p.setup.turns} scored replies over ${p.setup.cases} test cases${p.setup.repeats ? `, ${p.setup.repeats} repeats each` : ''}.`,
  });

  b.push({ t: 'h', level: 2, text: 'Recommendations' });
  b.push({
    t: 'table',
    head: ['Question', 'Call', 'Based on', 'Evidence'],
    rows: p.recommendations.map((r) => [r.title, callText(r, label), r.basis, r.detail]),
  });
  b.push({
    t: 'p',
    text: 'A provider is named only when the top two both have enough data (10 or more observations; 5 for interruptions) and the gap is clearly larger than noise: non-overlapping 95% intervals, or a minimum relative gap where no interval exists. Otherwise the table says "No winner" or "Not enough data" instead of guessing.',
  });

  b.push({ t: 'h', level: 2, text: 'What was compared' });
  b.push({
    t: 'table',
    head: ['Provider', 'Type', 'Models'],
    rows: p.providers.map((x) => [
      x.label,
      KIND[x.kind] ?? x.kind,
      (p.setup.models[x.id] ?? []).join(', ') || '–',
    ]),
  });
  b.push({
    t: 'ul',
    items: [
      'Same system prompt, same input audio (clips streamed at real-time pace, byte-identical), same language hint, and the same turn-end silence (700 ms by default) for every provider.' +
        (p.setup.systemPrompt ? ` System prompt: "${p.setup.systemPrompt}"` : ''),
      "Unavoidable differences: voices are comparable, not identical. Gemini native-audio models take no explicit language code, so language is steered only by the prompt. The Sarvam cascade adds STT, LLM and TTS hops and has no server-side barge-in. Gemini's Interrupt button is client-side only (barge-in cases are the fair interruption comparison).",
      'OpenAI and Gemini report what they "heard" through a side channel that may differ from what the model processed; Sarvam shows its real STT output.',
      "Sarvam's adapter does not do tool calling, so those cases are marked unsupported for it, not failed.",
    ],
  });

  b.push({ t: 'h', level: 2, text: 'Leaderboard' });
  const cell = (id: string): MetricsCell => p.metrics.overall[id]!;
  b.push({
    t: 'table',
    head: [
      'Provider',
      'Replies',
      'TTFB median (p95)',
      'Total median',
      'WER',
      'Reply language OK',
      'Turn errors',
      'Failed runs',
      'Cost / turn',
      'Cost / audio min',
    ],
    rows: ids.map((id) => {
      const c = cell(id);
      return [
        label(id),
        `${c.turns}${c.enough ? '' : ' (small n)'}`,
        `${ms(c.ttfbMedianMs)}${c.ttfbP95Ms != null ? ` (${ms(c.ttfbP95Ms)})` : ''}`,
        ms(c.totalMedianMs),
        pct(c.werMedian),
        c.langN ? `${pct(c.langCorrectRate)} (n=${c.langN})` : '–',
        pct(c.errorRate),
        `${c.runsFailed}/${c.runsTotal}`,
        usd(c.costPerTurnUsd),
        `${usd(c.costPerAudioMinuteUsd)} (n=${c.costN})`,
      ];
    }),
  });

  const lat = ids.map((id) => ({ id, label: label(id), values: p.latency[id] ?? [] }));
  b.push({
    t: 'chart',
    svg: boxPlotSvg(lat, {
      title: 'Time to first audio per provider (box: quartiles, whiskers: 5th to 95th percentile)',
    }),
    caption:
      'Time to first audio after the reference speech end. Box = quartiles, whiskers = 5th to 95th percentile.',
  });
  b.push({
    t: 'table',
    head: ['Provider', 'n', 'p5', 'q1', 'median', 'q3', 'p95'],
    rows: lat
      .filter((s) => s.values.length)
      .map((s) => {
        const v = [...s.values].sort((x, y) => x - y);
        return [
          s.label,
          String(v.length),
          ...[0.05, 0.25, 0.5, 0.75, 0.95].map((q) => ms(quantile(v, q))),
        ];
      }),
  });

  b.push({ t: 'h', level: 2, text: 'Blind human ratings (1 to 5)' });
  const anyHuman = ids.some((id) => (p.human.overall[id]?.ratings ?? 0) > 0);
  if (!anyHuman) {
    b.push({ t: 'p', text: 'No blind ratings recorded yet.' });
  } else {
    b.push({
      t: 'table',
      head: [
        'Provider',
        ...RATING_CRITERIA.map((k) => RATING_LABELS[k].split(' (')[0]!),
        'Overall [95% CI]',
        'Best picks',
        'Ratings / raters',
      ],
      rows: ids.map((id) => [label(id), ...humanRow(p.human.overall[id])]),
    });
    const cats = [
      ...new Set(ids.flatMap((id) => Object.keys(p.human.byCategory[id] ?? {}))),
    ].sort();
    b.push({
      t: 'chart',
      svg: groupedBarsSvg(
        cats,
        ids.map((id) => ({
          id,
          label: label(id),
          values: cats.map((c) => p.human.byCategory[id]?.[c]?.overallMean ?? null),
        })),
        { max: 5, title: 'Mean human score by category (1 to 5)' },
      ),
      caption: 'Mean overall human score by test category.',
    });
    b.push({
      t: 'table',
      head: ['Category', ...ids.map(label)],
      rows: cats.map((c) => [
        c,
        ...ids.map((id) => score(p.human.byCategory[id]?.[c]?.overallMean ?? null)),
      ]),
    });
  }

  b.push({ t: 'h', level: 2, text: 'By language' });
  const langs = [
    ...new Set(ids.flatMap((id) => Object.keys(p.metrics.byLanguage[id] ?? {}))),
  ].sort();
  b.push({
    t: 'table',
    head: ['Language', ...ids.map(label)],
    rows: langs.map((l) => [
      l,
      ...ids.map((id) => {
        const c = p.metrics.byLanguage[id]?.[l];
        if (!c) return '–';
        const h = p.human.byLanguage[id]?.[l];
        return `TTFB ${ms(c.ttfbMedianMs)} · WER ${pct(c.werMedian)} · lang ${pct(c.langCorrectRate)}${h && h.ratings ? ` · human ${score(h.overallMean)}` : ''} (n=${c.turns})`;
      }),
    ]),
  });

  b.push({ t: 'h', level: 2, text: 'Test environment' });
  const e = p.env;
  b.push({
    t: 'ul',
    items: [
      `OS: ${e.os.platform} ${e.os.release} (${e.os.arch}), ${e.os.cpus} CPUs, Node ${e.os.node}`,
      `Timezone: ${e.os.timezone} · App version ${e.app.version}`,
      e.network
        ? `Network probed ${e.network.probedAt.slice(0, 16).replace('T', ' ')} UTC${e.network.location ? ` · approximate location: ${[e.network.location.city, e.network.location.region, e.network.location.country].filter(Boolean).join(', ')} (${e.network.location.org})` : ' · location not recorded'}`
        : 'Network info was not recorded for this report.',
    ],
  });
  if (e.network) {
    b.push({
      t: 'table',
      head: ['Provider host', 'Median round trip to first byte'],
      rows: Object.entries(e.network.rtt).map(([id, r]) => [
        `${label(id)} (${r.host})`,
        r.medianMs == null ? `unreachable${r.error ? `: ${r.error}` : ''}` : `${r.medianMs} ms`,
      ]),
    });
  }

  b.push({ t: 'h', level: 2, text: 'How to read this report' });
  b.push({
    t: 'ul',
    items: [
      ...p.metrics.notes,
      'Human scores: the confidence interval treats ratings as independent; several ratings by one rater on one item are correlated, so it is slightly optimistic. Cells under 10 ratings are flagged "small n".',
      'Costs are estimates from config/pricing.json (edit it when prices change). Unknown cost is shown as "–", never 0.',
      'This is one machine, one network and one point in time. Re-run before deciding anything expensive.',
    ],
  });
  return b;
}

// ---- Markdown ---------------------------------------------------------------------------------

const mdCell = (s: string) => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

export function renderMarkdown(p: ResultsPayload): string {
  const out: string[] = [];
  for (const blk of reportBlocks(p)) {
    switch (blk.t) {
      case 'banner':
        out.push(`> **${blk.text}**`);
        break;
      case 'h':
        out.push(`${'#'.repeat(blk.level)} ${blk.text}`);
        break;
      case 'p':
        out.push(blk.text);
        break;
      case 'ul':
        out.push(blk.items.map((i) => `- ${i}`).join('\n'));
        break;
      case 'table':
        if (blk.rows.length === 0) break;
        out.push(
          [
            `| ${blk.head.map(mdCell).join(' | ')} |`,
            `| ${blk.head.map(() => '---').join(' | ')} |`,
            ...blk.rows.map((r) => `| ${r.map(mdCell).join(' | ')} |`),
          ].join('\n'),
        );
        break;
      case 'chart':
        out.push(`*${blk.caption}* (chart in the HTML version)`);
        break;
    }
  }
  return out.join('\n\n') + '\n';
}

// ---- HTML -------------------------------------------------------------------------------------

const PAGE_CSS = `
:root { --page: #f9f9f7; --card: #fcfcfb; --ink: #0b0b0b; --ink2: #52514e; --line: #e1e0d9; --warn-bg: #fff4d6; --warn-line: #eda100; }
@media (prefers-color-scheme: dark) { :root:where(:not([data-theme="light"])) { --page: #0d0d0d; --card: #1a1a19; --ink: #f0efec; --ink2: #c3c2b7; --line: #2c2c2a; --warn-bg: #3a2f10; --warn-line: #c98500; } }
body { margin: 0; background: var(--page); color: var(--ink); font: 15px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width: 1040px; margin: 0 auto; padding: 24px 20px 60px; }
h1 { font-size: 24px; margin: 8px 0; } h2 { font-size: 18px; margin: 32px 0 8px; border-bottom: 1px solid var(--line); padding-bottom: 4px; }
p, li { color: var(--ink2); } .banner { background: var(--warn-bg); border: 1px solid var(--warn-line); border-radius: 8px; padding: 10px 14px; color: var(--ink); font-weight: 600; }
table { border-collapse: collapse; width: 100%; font-size: 13.5px; margin: 10px 0; } .scroll { overflow-x: auto; }
th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid var(--line); vertical-align: top; } th { color: var(--ink); font-weight: 600; }
.chart { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 12px; margin: 12px 0; } .cap { font-size: 12.5px; color: var(--ink2); margin: 4px 0 0; }
`;

export function renderHtml(p: ResultsPayload): string {
  const parts: string[] = [];
  for (const blk of reportBlocks(p)) {
    switch (blk.t) {
      case 'banner':
        parts.push(`<p class="banner">${escapeXml(blk.text)}</p>`);
        break;
      case 'h':
        parts.push(`<h${blk.level}>${escapeXml(blk.text)}</h${blk.level}>`);
        break;
      case 'p':
        parts.push(`<p>${escapeXml(blk.text)}</p>`);
        break;
      case 'ul':
        parts.push(`<ul>${blk.items.map((i) => `<li>${escapeXml(i)}</li>`).join('')}</ul>`);
        break;
      case 'table':
        if (blk.rows.length === 0) break;
        parts.push(
          `<div class="scroll"><table><thead><tr>${blk.head.map((h) => `<th>${escapeXml(h)}</th>`).join('')}</tr></thead><tbody>${blk.rows
            .map((r) => `<tr>${r.map((c) => `<td>${escapeXml(c)}</td>`).join('')}</tr>`)
            .join('')}</tbody></table></div>`,
        );
        break;
      case 'chart':
        parts.push(
          `<div class="chart viz-root">${blk.svg}<p class="cap">${escapeXml(blk.caption)}</p></div>`,
        );
        break;
    }
  }
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Speech-to-speech bake-off report${p.synthetic ? ' (synthetic sample)' : ''}</title>
<style>${PAGE_CSS}${CHART_CSS}</style></head>
<body><main>${parts.join('\n')}</main></body></html>
`;
}
