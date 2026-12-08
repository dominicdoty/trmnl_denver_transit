import { tracing } from "cloudflare:workers";
import { Hono } from "hono";
import { StatusCodes } from "http-status-codes";
import { DATA } from "./gtfs_schedule.js";
import { getStopPredictions } from "./predictions.js";
import { localNow, minutesToDate, upcomingArrivals } from "./schedule.js";

const app = new Hono();
const tFmt = new Intl.DateTimeFormat([], {
  timeZone: "America/Denver",
  hour12: true,
  timeStyle: "short",
});
const DEFAULT_CARS: string[] = [];
const MAX_TRAINS = 10;
// A live arrival may be matched to a scheduled slot up to this many minutes
// after the slot's scheduled time. The same lookback keeps those slots around
// long enough for a late train to be matched.
const LATE_TRAIN_WINDOW_MINUTES = 15;
const LATE_TRAIN_WINDOW_MS = LATE_TRAIN_WINDOW_MINUTES * 60_000;

app.get("/", async (c) => {
  const {
    stop_display_name,
    route_display_name,
    stop_id,
    route_id,
  } = c.req.query();

  // Ensure we have both stop + route defined
  if (!stop_id || !route_id) {
    return c.text(
      `${StatusCodes.BAD_REQUEST}: route_id and stop_id both required at this moment`,
      StatusCodes.BAD_REQUEST
    );
  }

  const requestSpan = tracing.getActiveSpan();
  requestSpan?.updateName("GET /");
  requestSpan?.setAttribute("transit.route_id", route_id);
  requestSpan?.setAttribute("transit.stop_id", stop_id);

  interface Train {
    cars: string[];
    scheduledTime: Date;
    actualTime: Date;
    isLate: boolean;
  }

  // Names come from the baked schedule unless the caller overrides them.
  const stopName = stop_display_name ?? DATA.stops[stop_id] ?? "Stop";
  const routeName = route_display_name ?? DATA.routes[route_id] ?? "Route";

  // Scheduled departures come from the baked GTFS schedule.
  const now = new Date(Date.now());
  const local = localNow(now);
  const scheduled = upcomingArrivals(
    route_id,
    stop_id,
    MAX_TRAINS + LATE_TRAIN_WINDOW_MINUTES + 1,
    local,
    LATE_TRAIN_WINDOW_MINUTES
  );

  const trains: Train[] = scheduled.map((minutes) => {
    const scheduledTime = minutesToDate(minutes, local);
    return {
      cars: DEFAULT_CARS,
      scheduledTime,
      actualTime: scheduledTime,
      isLate: false,
    };
  });

  // Cache predictions per route/stop. Refresh more often as the next arrival
  // gets closer; the cache is per-colo and best-effort.
  const nextScheduled = trains.find(
    (train) => train.scheduledTime.getTime() > now.getTime()
  );
  const nextScheduledMs = nextScheduled
    ? nextScheduled.scheduledTime.getTime() - now.getTime()
    : Number.POSITIVE_INFINITY;
  const predictions = await tracing.enterSpan(
    "prediction.get",
    async (span) => {
      const result = await getStopPredictions(
        route_id,
        stop_id,
        now.getTime(),
        nextScheduledMs
      );
      span.setAttribute("prediction.cache_status", result.cacheStatus);
      span.setAttribute("prediction.cache_age_ms", result.cacheAgeMs);
      span.setAttribute(
        "prediction.refresh_interval_ms",
        result.refreshIntervalMs
      );
      span.setAttribute("prediction.arrivals", result.arrivals.length);

      if (result.cacheStatus !== "hit") {
        console.log({
          event: "prediction_cache",
          route_id,
          stop_id,
          status: result.cacheStatus,
          cache_age_ms: result.cacheAgeMs,
          refresh_interval_ms: result.refreshIntervalMs,
          arrivals: result.arrivals.length,
        });
      }

      return result;
    }
  );

  // Match live arrivals to scheduled slots. The lookback slots may be in the
  // past, which lets a late train stay on the board after its scheduled time
  // passes. Each live arrival is assigned to at most one slot.
  const matched = new Set<Train>();
  const liveArrivals = [...predictions.arrivals].sort(
    (a, b) => a.arrivalSeconds - b.arrivalSeconds
  );
  for (const update of liveArrivals) {
    const arrivalTime = new Date(update.arrivalSeconds * 1000);
    let train: Train | undefined;
    let bestDeltaMs = Number.POSITIVE_INFINITY;
    for (const candidate of trains) {
      if (matched.has(candidate)) continue;
      const deltaMs = arrivalTime.getTime() - candidate.scheduledTime.getTime();
      if (deltaMs < 0 || deltaMs >= LATE_TRAIN_WINDOW_MS) continue;
      if (deltaMs < bestDeltaMs) {
        train = candidate;
        bestDeltaMs = deltaMs;
      }
    }
    if (!train) continue;

    train.cars = update.cars;
    train.actualTime = arrivalTime;
    train.isLate = arrivalTime.getTime() > train.scheduledTime.getTime();
    matched.add(train);
  }

  // Drop slots whose actual arrival has already passed, then return the next
  // MAX_TRAINS in actual arrival order.
  const upcomingTrains = trains
    .filter((train) => train.actualTime.getTime() > now.getTime())
    .sort((a, b) => a.actualTime.getTime() - b.actualTime.getTime())
    .slice(0, MAX_TRAINS);

  const trainJson = upcomingTrains.map((v) => ({
    cars: v.cars,
    scheduledTime: tFmt.format(v.scheduledTime),
    actualTime: tFmt.format(v.actualTime),
    minutesToArrival: Math.round(
      ((v.actualTime.getTime() - now.getTime()) / 60000) * 10
    ) / 10,
    isLate: v.isLate,
  }));

  // Keep the HTTP response cache short; prediction reuse is handled separately.
  return c.json(
    {
      stopDisplayName: stopName,
      routeDisplayName: routeName,
      trains: trainJson,
    },
    200,
    {
      "Cache-Control": "public, max-age=20",
      "X-Prediction-Cache": predictions.cacheStatus,
    }
  );
});

export default app;
