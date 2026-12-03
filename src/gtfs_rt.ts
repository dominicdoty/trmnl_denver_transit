import protobuf from "protobufjs/minimal";

/**
 * Minimal GTFS-realtime (TripUpdate) reader.
 *
 * Decoding the whole RTD feed with `gtfs-realtime-bindings` materializes ~430
 * entities and ~12k stop time updates per request. This module walks the raw
 * wire format instead and keeps only the arrival updates for one
 * (route, stop) pair.
 *
 * Wire layout used here (transit_realtime.FeedMessage):
 *   FeedMessage.entity        = 2
 *   FeedEntity.tripUpdate     = 3
 *   TripUpdate.trip           = 1
 *   TripUpdate.stopTimeUpdate = 2
 *   TripUpdate.vehicle        = 3
 *   TripDescriptor.routeId    = 5
 *   StopTimeUpdate.stopId     = 4
 *   StopTimeUpdate.arrival    = 2
 *   StopTimeEvent.time        = 2
 *   VehicleDescriptor.label   = 2
 */

const FEED_ENTITY = 2;
const ENTITY_TRIP_UPDATE = 3;
const TRIP_UPDATE_TRIP = 1;
const TRIP_UPDATE_STOP_TIME_UPDATE = 2;
const TRIP_UPDATE_VEHICLE = 3;
const TRIP_DESCRIPTOR_ROUTE_ID = 5;
const STOP_TIME_UPDATE_ARRIVAL = 2;
const STOP_TIME_UPDATE_STOP_ID = 4;
const STOP_TIME_EVENT_TIME = 2;
const VEHICLE_DESCRIPTOR_LABEL = 2;

const textEncoder = new TextEncoder();

export interface StopUpdate {
  /** Arrival time as a UNIX timestamp in seconds. */
  arrivalSeconds: number;
  /** Vehicle label split on commas (GTFS-RT has no car list field). */
  cars: string[];
}

/**
 * Reads `len` bytes as UTF-8. `protobufjs`'s `reader.string()` always consumes
 * a length prefix first, so it cannot be used after the length has already been
 * read. `utf8.read` also takes (buffer, start, END) — not a length.
 */
function readStringAt(buf: Uint8Array, start: number, len: number): string {
  return protobuf.util.utf8.read(buf, start, start + len);
}

function bytesEqual(
  buf: Uint8Array,
  start: number,
  len: number,
  expected: Uint8Array
): boolean {
  if (len !== expected.length) return false;
  for (let i = 0; i < len; i++) {
    if (buf[start + i] !== expected[i]) return false;
  }
  return true;
}

/** protobufjs yields a Long when long.js is configured, a number otherwise. */
function readInt64(reader: protobuf.Reader): number {
  const raw = reader.int64() as number | { toNumber(): number };
  return typeof raw === "number" ? raw : raw.toNumber();
}

export function extractStopUpdates(
  bytes: Uint8Array,
  routeId: string,
  stopId: string
): StopUpdate[] {
  const routeIdBytes = textEncoder.encode(routeId);
  const stopIdBytes = textEncoder.encode(stopId);
  const results: StopUpdate[] = [];
  const reader = new protobuf.Reader(bytes);
  const feedLen = reader.len;

  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if ((tag >>> 3) !== FEED_ENTITY || (tag & 7) !== 2) {
      reader.skipType(tag & 7);
      continue;
    }

    const entityLen = reader.uint32();
    const entityEnd = reader.pos + entityLen;

    // Bound the same reader to this entity instead of allocating a subarray
    // and Reader per entity. Restore the feed bounds after the entity.
    reader.len = entityEnd;

    while (reader.pos < entityEnd) {
      const entityTag = reader.uint32();
      if ((entityTag >>> 3) !== ENTITY_TRIP_UPDATE || (entityTag & 7) !== 2) {
        reader.skipType(entityTag & 7);
        continue;
      }

      const tripUpdateLen = reader.uint32();
      const tripUpdateEnd = reader.pos + tripUpdateLen;
      let matchedRoute = false;
      let labelStart = -1;
      let labelLen = 0;
      const arrivals: number[] = [];

      // `trip` is field 1 and therefore appears before `stopTimeUpdate`
      // (field 2). Read the route first and, when it doesn't match, jump
      // straight past the whole tripUpdate instead of walking its ~27 stop
      // time updates.
      while (reader.pos < tripUpdateEnd) {
        const tripUpdateTag = reader.uint32();
        const field = tripUpdateTag >>> 3;
        if ((tripUpdateTag & 7) !== 2) {
          reader.skipType(tripUpdateTag & 7);
          continue;
        }

        const len = reader.uint32();
        const fieldEnd = reader.pos + len;

        if (field === TRIP_UPDATE_TRIP) {
          while (reader.pos < fieldEnd) {
            const tripTag = reader.uint32();
            if ((tripTag >>> 3) === TRIP_DESCRIPTOR_ROUTE_ID && (tripTag & 7) === 2) {
              const routeLen = reader.uint32();
              matchedRoute = bytesEqual(
                reader.buf,
                reader.pos,
                routeLen,
                routeIdBytes
              );
              reader.pos = fieldEnd;
              break;
            } else {
              reader.skipType(tripTag & 7);
            }
          }
        } else if (!matchedRoute) {
          reader.pos = fieldEnd;
          continue;
        } else if (field === TRIP_UPDATE_VEHICLE) {
          while (reader.pos < fieldEnd) {
            const vehicleTag = reader.uint32();
            if ((vehicleTag >>> 3) === VEHICLE_DESCRIPTOR_LABEL && (vehicleTag & 7) === 2) {
              labelLen = reader.uint32();
              labelStart = reader.pos;
              reader.pos += labelLen;
            } else {
              reader.skipType(vehicleTag & 7);
            }
          }
        } else if (field === TRIP_UPDATE_STOP_TIME_UPDATE) {
          let matchedStop = false;
          let arrivalStart = -1;
          let arrivalEnd = -1;

          // Stop IDs come after arrivals on the wire. Scan the stop update
          // first and only decode the arrival event for the matching stop.
          while (reader.pos < fieldEnd) {
            const stopTag = reader.uint32();
            const stopField = stopTag >>> 3;
            if ((stopTag & 7) !== 2) {
              reader.skipType(stopTag & 7);
              continue;
            }
            const stopLen = reader.uint32();
            const stopEnd = reader.pos + stopLen;
            if (stopField === STOP_TIME_UPDATE_STOP_ID) {
              if (bytesEqual(reader.buf, reader.pos, stopLen, stopIdBytes)) {
                matchedStop = true;
              }
              reader.pos = stopEnd;
            } else if (stopField === STOP_TIME_UPDATE_ARRIVAL) {
              arrivalStart = reader.pos;
              arrivalEnd = stopEnd;
              reader.pos = stopEnd;
            } else {
              reader.pos = stopEnd;
            }
          }

          if (matchedStop && arrivalStart >= 0) {
            reader.pos = arrivalStart;
            let arrivalSeconds: number | null = null;
            while (reader.pos < arrivalEnd) {
              const eventTag = reader.uint32();
              if ((eventTag >>> 3) === STOP_TIME_EVENT_TIME && (eventTag & 7) === 0) {
                arrivalSeconds = readInt64(reader);
              } else {
                reader.skipType(eventTag & 7);
              }
            }
            if (arrivalSeconds !== null) arrivals.push(arrivalSeconds);
          }
        }

        // Always resume at the end of this field, whatever was parsed inside.
        reader.pos = fieldEnd;
      }

      if (matchedRoute && arrivals.length > 0) {
        const cars =
          labelStart >= 0
            ? readStringAt(reader.buf, labelStart, labelLen).split(",")
            : [];
        for (const arrivalSeconds of arrivals) {
          results.push({ arrivalSeconds, cars });
        }
      }

      reader.pos = tripUpdateEnd;
    }

    reader.len = feedLen;
    reader.pos = entityEnd;
  }

  return results;
}
