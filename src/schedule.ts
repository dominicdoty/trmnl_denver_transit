import { DATA } from "./gtfs_schedule.js";

/**
 * Scheduled departures for a (route, stop) pair, resolved against the service
 * calendar baked into `gtfs_schedule.ts`.
 */

export interface ScheduledArrival {
  /** Minutes since local midnight. */
  minutes: number;
}

export interface ServiceDate {
  weekday: string;
  year: number;
  month: number;
  day: number;
  minutesOfDay: number;
  /** Milliseconds the local wall clock is ahead of UTC at this instant. */
  offsetMs: number;
}

const dateFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Denver",
  hour12: false,
  weekday: "short",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

const WEEKDAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Current wall-clock time in Denver, derived without a timezone library. */
export function localNow(now: Date): ServiceDate {
  const parts = dateFmt.formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  // Intl renders midnight as 24 in some locales; normalise it to 0.
  const hour = Number(get("hour")) % 24;
  const minute = Number(get("minute"));
  const year = Number(get("year"));
  const month = Number(get("month"));
  const day = Number(get("day"));
  // The same parts, reinterpreted as UTC, give the local wall clock; the gap
  // to the real instant is the timezone offset. Deriving it here avoids a
  // second formatToParts call per request.
  const asUtc = Date.UTC(year, month - 1, day, hour, minute);
  return {
    weekday: get("weekday"),
    year,
    month,
    day,
    minutesOfDay: hour * 60 + minute,
    offsetMs: asUtc - Math.floor(now.getTime() / 60000) * 60000,
  };
}

function lowerBound(sorted: number[], target: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sorted[mid] < target) low = mid + 1;
    else high = mid;
  }
  return low;
}

/**
 * Returns up to `limit` scheduled arrivals at `stopId` on `routeId`, as minutes
 * since local midnight (may exceed 1440 for after-midnight trips).
 *
 * `lookbackMinutes` also includes slots that departed up to that many minutes
 * ago. That keeps a late train's scheduled slot available for real-time
 * matching after the slot's scheduled time has passed.
 */
export function upcomingArrivals(
  routeId: string,
  stopId: string,
  limit: number,
  local: ServiceDate,
  lookbackMinutes = 0
): number[] {
  const day = WEEKDAY_NAMES.indexOf(local.weekday);
  if (day < 0) return [];

  const group = DATA.dayGroups[day];
  if (!group) return [];

  const sorted = DATA.schedules[`${routeId}|${stopId}`]?.[group];
  if (!sorted || sorted.length === 0) return [];

  const from = local.minutesOfDay - lookbackMinutes;
  const arrivals: number[] = [];
  for (
    let i = lowerBound(sorted, from);
    i < sorted.length && arrivals.length < limit;
    i++
  ) {
    arrivals.push(sorted[i]);
  }
  for (let i = 0; arrivals.length < limit && i < sorted.length; i++) {
    arrivals.push(sorted[i] + 1440);
  }

  return arrivals;
}

/**
 * Converts minutes-since-midnight back to a real Date.
 *
 * `Date.UTC` gives us the *wall clock* as if it were UTC; the true instant is
 * that value minus Denver's offset at that moment, so the result renders back
 * to the same local time.
 */
export function minutesToDate(
  minutes: number,
  local: ServiceDate
): Date {
  const wallClock = Date.UTC(
    local.year,
    local.month - 1,
    local.day,
    0,
    minutes,
    0,
    0
  );
  return new Date(wallClock - local.offsetMs);
}
