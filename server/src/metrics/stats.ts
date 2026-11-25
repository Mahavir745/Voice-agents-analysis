export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  if (s.length === 1) return s[0]!;
  const idx = (p / 100) * (s.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  return s[lo]! + (s[hi]! - s[lo]!) * (idx - lo);
}

export const median = (v: number[]) => percentile(v, 50);

export function mean(values: number[]): number | null {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

/**
 * 95% bootstrap confidence interval of the mean. Seeded, so the same data always gives the same
 * interval. Returns null for fewer than 2 values (an interval would be meaningless).
 */
export function bootstrapMeanCi(
  values: number[],
  iterations = 1000,
  seed = 12345,
): [number, number] | null {
  if (values.length < 2) return null;
  let s = seed >>> 0 || 1;
  const rand = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
  const means: number[] = [];
  for (let i = 0; i < iterations; i++) {
    let sum = 0;
    for (let j = 0; j < values.length; j++) sum += values[Math.floor(rand() * values.length)]!;
    means.push(sum / values.length);
  }
  return [percentile(means, 2.5)!, percentile(means, 97.5)!];
}

/** 95% bootstrap confidence interval of the median (seeded). Null for fewer than 2 values. */
export function bootstrapMedianCi(
  values: number[],
  iterations = 1000,
  seed = 54321,
): [number, number] | null {
  if (values.length < 2) return null;
  let s = seed >>> 0 || 1;
  const rand = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
  const meds: number[] = [];
  for (let i = 0; i < iterations; i++) {
    const sample = Array.from(
      { length: values.length },
      () => values[Math.floor(rand() * values.length)]!,
    );
    meds.push(percentile(sample, 50)!);
  }
  return [percentile(meds, 2.5)!, percentile(meds, 97.5)!];
}
