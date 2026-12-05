import { useCallback, useEffect, useRef, useState } from "react";
import type { HomeOverview } from "@devmoter/contracts";
import { fetchOverview, HomeApiError } from "../services/home-api.ts";

export type Connection = "connecting" | "connected" | "disconnected";

export interface OverviewState {
  connection: Connection;
  data: HomeOverview | null;
  updatedAt: string | null;
  errorStatus: number | null;
  refresh: () => void;
}

const INTERVAL_MS = 10_000;
const TIMEOUT_MS = 8_000;

/** Polls the local HOME API. On failure the last data is dropped: stale values must not look live. */
export function useOverview(onUnauthorized?: () => void): OverviewState {
  const [state, setState] = useState<Omit<OverviewState, "refresh">>({ connection: "connecting", data: null, updatedAt: null, errorStatus: null });
  const inFlight = useRef<AbortController | null>(null);

  const load = useCallback(async (background = false) => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const data = await fetchOverview(controller.signal, background);
      setState({ connection: "connected", data, updatedAt: new Date().toISOString(), errorStatus: null });
    } catch (error) {
      const errorStatus = error instanceof HomeApiError ? (error.status ?? null) : null;
      if (errorStatus === 401) onUnauthorized?.();
      if (inFlight.current === controller) setState({ connection: "disconnected", data: null, updatedAt: null, errorStatus });
    } finally {
      clearTimeout(timer);
    }
  }, [onUnauthorized]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load(true);
    }, INTERVAL_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void load(true);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      inFlight.current?.abort();
    };
  }, [load]);

  return { ...state, refresh: () => void load() };
}
