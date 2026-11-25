import { useEffect, useRef, type MutableRefObject } from 'react';

/** Scrolling level meter. `level` is a ref the producer bumps with peak values; we decay it each frame. */
export function Waveform({
  label,
  level,
  color,
}: {
  label: string;
  level: MutableRefObject<number>;
  color: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const hist: number[] = new Array(120).fill(0);
    let raf = 0;
    let frame = 0;
    const draw = () => {
      frame++;
      if (frame % 2 === 0) {
        hist.push(level.current);
        hist.shift();
        level.current *= 0.4;
      }
      const w = canvas.width;
      const h = canvas.height;
      ctx.clearRect(0, 0, w, h);
      ctx.fillStyle = getComputedStyle(canvas).getPropertyValue('color') || '#888';
      ctx.globalAlpha = 0.9;
      ctx.fillStyle = color.startsWith('var(')
        ? getComputedStyle(canvas).getPropertyValue(color.slice(4, -1)).trim() || '#888'
        : color;
      const bw = w / hist.length;
      hist.forEach((v, i) => {
        const bh = Math.max(2, Math.min(1, v * 2.5) * h);
        ctx.fillRect(i * bw, (h - bh) / 2, Math.max(1, bw - 1), bh);
      });
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => cancelAnimationFrame(raf);
  }, [level, color]);

  return (
    <div className="wave">
      <span>{label}</span>
      <canvas ref={ref} width={480} height={48} />
    </div>
  );
}
