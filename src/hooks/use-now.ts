'use client';

import { useEffect, useState } from 'react';

/**
 * Returns a reactive epoch-millisecond timestamp kept fresh on an interval.
 * Avoids calling `Date.now()` directly during React render.
 */
export function useNow(intervalMs: number = 15_000): number {
  const [now, setNow] = useState<number>(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => {
      setNow(Date.now());
    }, intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);

  return now;
}
