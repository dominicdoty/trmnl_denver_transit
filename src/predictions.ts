/// <reference lib="dom" />

import { tracing } from "cloudflare:workers";
import { extractStopUpdates, type StopUpdate } from "./gtfs_rt.js";
import { GTFSRT_URL } from "./config.js";

const CACHE_MAX_AGE_SECONDS = 300;
const MAX_REFRESH_MS = 180_000;
const MIN_REFRESH_MS = 30_000;
// 10 minutes out -> 3 minutes; 2 minutes out -> 36 seconds, floored at 30s.
const REFRESH_MS_PER_MS_TO_ARRIVAL = 0.3;

interface PredictionPayload {
  fetchedAt: number;
  arrivals: StopUpdate[];
}

export interface PredictionResult {
  arrivals: StopUpdate[];
  cacheStatus: "hit" | "miss" | "refresh" | "stale";
  cacheAgeMs: number;
  refreshIntervalMs: number;
}

interface WorkerCacheStorage extends CacheStorage {
  default: Cache;
}

const cache = (globalThis as unknown as { caches?: WorkerCacheStorage }).caches
  ?.default;

function cacheKey(routeId: string, stopId: string): Request {
  const url = new URL("https://gtfs-predictions.internal/");
  url.searchParams.set("route_id", routeId);
  url.searchParams.set("stop_id", stopId);
  return new Request(url);
}

async function readCache(
  routeId: string,
  stopId: string
): Promise<PredictionPayload | undefined> {
  if (!cache) return undefined;
  try {
    const response = await cache.match(cacheKey(routeId, stopId));
    if (!response) return undefined;
    return (await response.json()) as PredictionPayload;
  } catch {
    return undefined;
  }
}

async function writeCache(
  routeId: string,
  stopId: string,
  payload: PredictionPayload
): Promise<void> {
  if (!cache) return;
  try {
    const response = new Response(JSON.stringify(payload), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": `public, max-age=${CACHE_MAX_AGE_SECONDS}`,
      },
    });
    await cache.put(cacheKey(routeId, stopId), response);
  } catch {
    // Prediction caching is best-effort; never fail a request over it.
  }
}

async function fetchPredictions(
  routeId: string,
  stopId: string
): Promise<PredictionPayload> {
  const response = await fetch(GTFSRT_URL, {
    method: "GET",
    redirect: "follow",
  });
  if (!response.ok) {
    throw new Error(`RTD feed returned ${response.status}`);
  }
  const body = new Uint8Array(await response.arrayBuffer());
  const arrivals = tracing.enterSpan("gtfs_rt.parse", (span) => {
    span.setAttribute("gtfs.feed_bytes", body.byteLength);
    const parsed = extractStopUpdates(body, routeId, stopId);
    span.setAttribute("gtfs.arrivals", parsed.length);
    return parsed;
  });
  return {
    fetchedAt: Date.now(),
    arrivals,
  };
}

export function refreshIntervalMs(msToArrival: number): number {
  if (!Number.isFinite(msToArrival)) return MAX_REFRESH_MS;
  return Math.min(
    MAX_REFRESH_MS,
    Math.max(MIN_REFRESH_MS, msToArrival * REFRESH_MS_PER_MS_TO_ARRIVAL)
  );
}

function nextLiveArrivalMs(payload: PredictionPayload, nowMs: number): number {
  let next = Infinity;
  for (const arrival of payload.arrivals) {
    const ms = arrival.arrivalSeconds * 1000 - nowMs;
    if (ms > 0 && ms < next) next = ms;
  }
  // If every cached arrival is already in the past, refresh on the floor.
  if (next === Infinity && payload.arrivals.length > 0) return 0;
  return next;
}

export async function getStopPredictions(
  routeId: string,
  stopId: string,
  nowMs: number,
  nextScheduledMs: number
): Promise<PredictionResult> {
  const cached = await readCache(routeId, stopId);
  if (cached) {
    const msToArrival = Math.min(
      nextLiveArrivalMs(cached, nowMs),
      nextScheduledMs
    );
    const refreshMs = refreshIntervalMs(msToArrival);
    const cacheAgeMs = nowMs - cached.fetchedAt;
    if (cacheAgeMs < refreshMs) {
      return {
        arrivals: cached.arrivals,
        cacheStatus: "hit",
        cacheAgeMs,
        refreshIntervalMs: refreshMs,
      };
    }
  }

  try {
    const fresh = await fetchPredictions(routeId, stopId);
    await writeCache(routeId, stopId, fresh);
    const msToArrival = Math.min(
      nextLiveArrivalMs(fresh, nowMs),
      nextScheduledMs
    );
    return {
      arrivals: fresh.arrivals,
      cacheStatus: cached ? "refresh" : "miss",
      cacheAgeMs: 0,
      refreshIntervalMs: refreshIntervalMs(msToArrival),
    };
  } catch (error) {
    if (cached) {
      const msToArrival = Math.min(
        nextLiveArrivalMs(cached, nowMs),
        nextScheduledMs
      );
      return {
        arrivals: cached.arrivals,
        cacheStatus: "stale",
        cacheAgeMs: nowMs - cached.fetchedAt,
        refreshIntervalMs: refreshIntervalMs(msToArrival),
      };
    }
    throw error;
  }
}
