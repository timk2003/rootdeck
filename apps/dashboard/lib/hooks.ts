"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { get } from "./api";

// ---------- realtime event bus (one EventSource per tab) ----------
type Listener = (data: any) => void;
const listeners = new Map<string, Set<Listener>>();
let source: EventSource | null = null;
let connected = false;
const connListeners = new Set<() => void>();

function ensureSource() {
  if (source || typeof window === "undefined") return;
  source = new EventSource("/api/v1/events", { withCredentials: true });
  const setConn = (v: boolean) => {
    connected = v;
    connListeners.forEach((l) => l());
  };
  source.addEventListener("hello", () => setConn(true));
  source.onerror = () => setConn(false);
  for (const ev of ["sessions", "activity", "system", "notifications"]) {
    source.addEventListener(ev, (e) => {
      const data = JSON.parse((e as MessageEvent).data);
      listeners.get(ev)?.forEach((l) => l(data));
    });
  }
}

export function closeEvents() {
  source?.close();
  source = null;
  connected = false;
  connListeners.forEach((listener) => listener());
}

export function useEvent(event: string, fn: Listener) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    ensureSource();
    const l: Listener = (d) => ref.current(d);
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event)!.add(l);
    return () => {
      listeners.get(event)?.delete(l);
    };
  }, [event]);
}

export function useLive(): boolean {
  return useSyncExternalStore(
    (cb) => {
      connListeners.add(cb);
      return () => connListeners.delete(cb);
    },
    () => connected,
    () => false,
  );
}

// ---------- data fetching ----------
export interface Resource<T> {
  data: T | null;
  error: Error | null;
  loading: boolean;
  reload: () => Promise<void>;
  set: (d: T) => void;
}

export function useApi<T = any>(path: string | null, opts: { refreshMs?: number; refreshOn?: string[] } = {}): Resource<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const pathRef = useRef(path);
  pathRef.current = path;

  const reload = useCallback(async () => {
    const p = pathRef.current;
    if (!p) return;
    try {
      const d = await get<T>(p);
      if (pathRef.current === p) {
        setData(d);
        setError(null);
      }
    } catch (e) {
      if (pathRef.current === p) setError(e as Error);
    } finally {
      if (pathRef.current === p) setLoading(false);
    }
  }, []);

  useEffect(() => {
    setLoading(Boolean(path));
    void reload();
    if (!opts.refreshMs || !path) return;
    const t = setInterval(() => {
      if (document.visibilityState === "visible") void reload();
    }, opts.refreshMs);
    return () => clearInterval(t);
  }, [path, opts.refreshMs, reload]);

  const refreshOn = opts.refreshOn ?? [];
  const debounce = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!refreshOn.length) return;
    ensureSource();
    const l: Listener = () => {
      if (debounce.current) clearTimeout(debounce.current);
      debounce.current = setTimeout(() => void reload(), 400);
    };
    for (const ev of refreshOn) {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)!.add(l);
    }
    return () => {
      for (const ev of refreshOn) listeners.get(ev)?.delete(l);
      if (debounce.current) clearTimeout(debounce.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshOn.join(","), reload]);

  return { data, error, loading, reload, set: setData };
}

/** Read a query-string parameter (static export has no dynamic route segments). */
export function useQueryParam(name: string): string | null {
  const [v, setV] = useState<string | null>(null);
  useEffect(() => {
    const read = () => setV(new URLSearchParams(window.location.search).get(name));
    read();
    window.addEventListener("popstate", read);
    return () => window.removeEventListener("popstate", read);
  }, [name]);
  return v;
}
