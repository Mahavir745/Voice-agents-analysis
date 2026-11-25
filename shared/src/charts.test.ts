import { describe, expect, it } from 'vitest';
import { boxPlotSvg, escapeXml, groupedBarsSvg, niceScale, quantile } from './charts';

const bad = (svg: string) => /NaN|undefined|Infinity/.test(svg);

describe('helpers', () => {
  it('quantile interpolates and niceScale picks round steps', () => {
    expect(quantile([1, 2, 3, 4, 5], 0.5)).toBe(3);
    expect(quantile([10, 20], 0.25)).toBe(12.5);
    expect(niceScale(1180, 5)).toEqual({ max: 1500, step: 500 });
    expect(niceScale(4.6, 5)).toEqual({ max: 5, step: 1 });
    expect(niceScale(0).max).toBe(1);
  });

  it('escapes markup', () => {
    expect(escapeXml('<b>"A&B"</b>')).toBe('&lt;b&gt;&quot;A&amp;B&quot;&lt;/b&gt;');
  });
});

describe('boxPlotSvg', () => {
  const series = [
    { id: 'openai', label: 'OpenAI', values: Array.from({ length: 50 }, (_, i) => 600 + i * 4) },
    { id: 'gemini', label: 'Gemini', values: Array.from({ length: 50 }, (_, i) => 800 + i * 5) },
    { id: 'sarvam', label: 'Sarvam <cascaded>', values: [1100, 1200, 1300] },
  ];

  it('draws one row per provider with a legend, direct labels, tooltips and stable slot colors', () => {
    const svg = boxPlotSvg(series, { title: 'Time to first audio' });
    expect(svg).toContain('aria-label="Time to first audio"');
    expect(svg.match(/class="s1"/g)!.length).toBeGreaterThanOrEqual(2); // legend swatch + box
    expect(svg).toContain('class="s2"');
    expect(svg).toContain('class="s3"');
    expect(svg).toContain('median 698 ms · n=50'); // values 600, 604 .. 796
    expect(svg).toContain('Sarvam &lt;cascaded&gt;');
    expect(svg).toContain('<title>');
    expect(bad(svg)).toBe(false);
  });

  it('handles empty input, empty series and a single value', () => {
    expect(boxPlotSvg([])).toContain('No data yet');
    const one = boxPlotSvg([
      { id: 'openai', label: 'OpenAI', values: [500] },
      { id: 'gemini', label: 'Gemini', values: [] },
    ]);
    expect(one).toContain('n=1');
    expect(one).not.toContain('Gemini'); // empty series dropped, so no legend for a lone series
    expect(bad(one)).toBe(false);
  });

  it('uses the same color slot for the same provider regardless of which are shown', () => {
    const only = boxPlotSvg([series[1]!, series[2]!]);
    expect(only).toContain('class="s2"');
    expect(only).not.toContain('class="s1"');
  });
});

describe('groupedBarsSvg', () => {
  it('skips missing values and categories with no data, and scales bars to the axis max', () => {
    const svg = groupedBarsSvg(
      ['hindi_qa', 'regional', 'empty'],
      [
        { id: 'openai', label: 'OpenAI', values: [5, 2.5, null] },
        { id: 'sarvam', label: 'Sarvam', values: [null, 5, null] },
      ],
      { max: 5, title: 'Human score by category' },
    );
    expect(svg).not.toContain('empty');
    expect((svg.match(/<path/g) ?? []).length).toBe(3);
    expect(svg).toContain('OpenAI · hindi_qa: 5');
    expect(svg).toContain('OpenAI · regional: 2.5');
    expect(bad(svg)).toBe(false);
  });

  it('says so when there is nothing to draw', () => {
    expect(groupedBarsSvg(['a'], [{ id: 'openai', label: 'OpenAI', values: [null] }])).toContain(
      'No data yet',
    );
  });
});
