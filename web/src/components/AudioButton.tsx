import { useState } from 'react';

// One clip plays at a time, and only when the user presses a button (never auto-play).
let current: HTMLAudioElement | null = null;

export function AudioButton({ src, label = 'Play' }: { src: string; label?: string }) {
  const [playing, setPlaying] = useState(false);
  return (
    <button
      onClick={() => {
        if (current) {
          current.pause();
          current = null;
        }
        if (playing) return setPlaying(false);
        const a = new Audio(src);
        current = a;
        a.onended = () => setPlaying(false);
        a.onerror = () => setPlaying(false);
        setPlaying(true);
        void a.play().catch(() => setPlaying(false));
      }}
    >
      {playing ? 'Stop' : label}
    </button>
  );
}
