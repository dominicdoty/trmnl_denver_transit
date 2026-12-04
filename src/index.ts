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
  const scheduled = upcomingArrivals(route_id, stop_id, 10, local);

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
  const nextScheduledMs = trains.length
    ? trains[0].scheduledTime.getTime() - now.getTime()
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

  // Match each live arrival to the nearest scheduled slot ahead of it.
  for (const update of predictions.arrivals) {
    const arrivalTime = new Date(update.arrivalSeconds * 1000);
    for (const train of trains) {
      const tDeltaMin =
        (arrivalTime.getTime() - train.scheduledTime.getTime()) / 1000 / 60;
      if (tDeltaMin > 0 && tDeltaMin < 15) {
        train.cars = update.cars;
        train.actualTime = arrivalTime;
        train.isLate = true;
      }
    }
  }

  const trainJson = trains.map((v) => ({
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
