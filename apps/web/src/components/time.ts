import { useEffect, useState } from 'react';

/** "3 min 10 s" */
export function lasts(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  return (s >= 60 ? `${Math.floor(s / 60)} min ` : '') + `${s % 60} s`;
}

export function useNow(ms = 1000) {
  const [t, setT] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setT(Date.now()), ms);
    return () => clearInterval(id);
  }, [ms]);
  return t;
}

export const since = (iso: string, now: number) => (now - Date.parse(iso)) / 1000;

export function ago(iso: string, now: number) {
  const m = Math.round(since(iso, now) / 60);
  return m < 1 ? 'less than a minute' : m === 1 ? '1 minute' : `${m} minutes`;
}
