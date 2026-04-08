import { useState, useEffect, useRef } from 'react';

export interface PollingMeta {
  source: 'live' | 'cache' | 'disk' | 'direct' | 'offline';
  note: string | null;
  checkedAt: string | null;
}

export function usePolling<T>(url: string, intervalMs: number): { data: T | null; error: string | null; meta: PollingMeta | null } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [meta, setMeta] = useState<PollingMeta | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval>>(undefined);

  useEffect(() => {
    const fetchData = async () => {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`${res.status}`);
        setData(await res.json());
        setError(null);
        setMeta({
          source: (res.headers.get('X-Dashboard-Source') as PollingMeta['source'] | null) ?? 'live',
          note: res.headers.get('X-Dashboard-Note'),
          checkedAt: res.headers.get('X-Dashboard-Checked-At'),
        });
      } catch (e) {
        setError(e instanceof Error ? e.message : 'fetch failed');
      }
    };

    fetchData();
    intervalRef.current = setInterval(fetchData, intervalMs);
    return () => clearInterval(intervalRef.current);
  }, [url, intervalMs]);

  return { data, error, meta };
}
