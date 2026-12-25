import { RequestSafetyError } from "./request-safety-error.js";
import { UUID_PATTERN } from "./bounds.js";

/** One operated leg. Airlines reuse a flight number for several legs on the same day. */
export type FlightLeg = {
  serverUuid: string;
  departureAirport: string | null;
  arrivalAirport: string | null;
  /** Scheduled gate departure, UTC ISO-8601. */
  departureTime: string | null;
  departureTimezone: string | null;
};

export type FlightRoute = { departureAirport?: string; arrivalAirport?: string };

/** The code and date do not identify exactly one leg. Nothing may be added. */
export class FlightRouteError extends RequestSafetyError {
  constructor(message: string) {
    super(message);
    this.name = "FlightRouteError";
  }
}

type Field = { number: number; value: bigint | Buffer | null };

function readVarint(data: Buffer, start: number): [bigint, number] {
  let value = 0n;
  for (let i = 0; i < 10; i++) {
    const byte = data[start + i];
    if (byte === undefined) break;
    value |= BigInt(byte & 0x7f) << BigInt(7 * i);
    if (!(byte & 0x80)) return [value, start + i + 1];
  }
  throw new RequestSafetyError("Flighty search response was not recognized.");
}

function readFields(data: Buffer): Field[] {
  const fields: Field[] = [];
  let at = 0;
  while (at < data.length) {
    let tag: bigint;
    [tag, at] = readVarint(data, at);
    const number = Number(tag >> 3n);
    const wire = Number(tag & 7n);
    let value: Field["value"] = null;
    if (wire === 0) {
      [value, at] = readVarint(data, at);
    } else {
      let length: bigint;
      if (wire === 2) [length, at] = readVarint(data, at);
      else if (wire === 1) length = 8n;
      else if (wire === 5) length = 4n;
      else throw new RequestSafetyError("Flighty search response was not recognized.");
      if (length > BigInt(data.length - at)) {
        throw new RequestSafetyError("Flighty search response was not recognized.");
      }
      const end = at + Number(length);
      if (wire === 2) value = data.subarray(at, end);
      at = end;
    }
    fields.push({ number, value });
  }
  return fields;
}

function messages(data: Buffer, number: number): Buffer[] {
  return readFields(data).flatMap((field) =>
    field.number === number && Buffer.isBuffer(field.value) ? [field.value] : []
  );
}

function descend(data: Buffer | undefined, ...path: number[]): Buffer | undefined {
  return path.reduce<Buffer | undefined>(
    (current, number) => (current ? messages(current, number)[0] : undefined),
    data
  );
}

function airportCode(airport: Buffer | undefined): string | null {
  const code = descend(airport, 3)?.toString("utf-8") ?? "";
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

function timezone(airport: Buffer | undefined): string | null {
  const zone = descend(airport, 5)?.toString("utf-8") ?? "";
  if (!/^[A-Za-z0-9_+/-]{1,64}$/.test(zone)) return null;
  try {
    new Intl.DateTimeFormat("en-CA", { timeZone: zone });
    return zone;
  } catch {
    return null;
  }
}

function scheduledDeparture(departure: Buffer | undefined): string | null {
  const stamp = descend(departure, 4, 1);
  const seconds = stamp && readFields(stamp).find((field) => field.number === 1)?.value;
  if (typeof seconds !== "bigint" || seconds <= 0n || seconds > 4_102_444_800n) return null;
  return new Date(Number(seconds) * 1000).toISOString();
}

/**
 * Legs are response field 2.1: id = 1, departure = 2, arrival = 3. Each side holds its
 * airport in field 1 (IATA = 3, timezone = 5); scheduled gate departure is 2.4.1.1.
 * Observed on a live response.
 */
export function parseSearchLegs(data: Buffer): FlightLeg[] {
  const legs = new Map<string, FlightLeg>();
  for (const result of messages(data, 2)) {
    for (const leg of messages(result, 1)) {
      const serverUuid = descend(leg, 1)?.toString("utf-8") ?? "";
      if (!UUID_PATTERN.test(serverUuid)) {
        throw new RequestSafetyError("Flighty search response was not recognized.");
      }
      const departure = descend(leg, 2);
      const airport = descend(departure, 1);
      legs.set(serverUuid.toLowerCase(), {
        serverUuid,
        departureAirport: airportCode(airport),
        arrivalAirport: airportCode(descend(leg, 3, 1)),
        departureTime: scheduledDeparture(departure),
        departureTimezone: timezone(airport),
      });
    }
  }
  return [...legs.values()];
}

/** The remote receipt sanitizer keeps 300 characters, so every message must fit. */
const MAX_ROUTE_ERROR = 300;

function describeLeg(leg: FlightLeg): string {
  const route = `${leg.departureAirport ?? "?"}-${leg.arrivalAirport ?? "?"}`;
  if (!leg.departureTime) return route;
  const local = new Intl.DateTimeFormat("en-CA", {
    timeZone: leg.departureTimezone ?? "UTC",
    dateStyle: "short",
    timeStyle: "short",
    hourCycle: "h23",
  }).format(new Date(leg.departureTime)).replace(",", "");
  return `${route} ${local}${leg.departureTimezone ? "" : " UTC"}`;
}

/** Instruction first, then as many whole legs as fit. */
function routeError(instruction: string, legs: FlightLeg[]): FlightRouteError {
  const prefix = `Nothing was added. ${instruction} Legs (local departure): `;
  const all = legs.map(describeLeg);
  for (let shown = all.length; shown > 0; shown--) {
    const more = shown < all.length ? `; +${all.length - shown} more` : "";
    const message = `${prefix}${all.slice(0, shown).join("; ")}${more}.`;
    if (message.length <= MAX_ROUTE_ERROR) return new FlightRouteError(message);
  }
  return new FlightRouteError(`Nothing was added. ${instruction}`);
}

/**
 * Return the only leg on this route across every candidate airline, or null when the
 * search found nothing. Throws instead of guessing between legs or trusting an unreadable one.
 */
export function selectLeg<T extends { leg: FlightLeg }>(found: T[], route: FlightRoute): T | null {
  if (found.length === 0) return null;
  const matches = new Map<string, T>();
  for (const item of found) {
    const { departureAirport, arrivalAirport, serverUuid } = item.leg;
    if (route.departureAirport && departureAirport !== route.departureAirport) continue;
    if (route.arrivalAirport && arrivalAirport !== route.arrivalAirport) continue;
    const id = serverUuid.toLowerCase();
    if (!matches.has(id)) matches.set(id, item);
  }
  const chosen = [...matches.values()];
  if (chosen.length === 0) {
    throw routeError("No leg matches the requested airports.", found.map((item) => item.leg));
  }
  if (chosen.length > 1) {
    throw routeError(
      route.departureAirport && route.arrivalAirport
        ? "Several flights match this number, date and route. Add the right one in the Flighty app."
        : "Several legs match. Never guess. Take the route from the conversation or booking email; ask the user only if neither shows it. Retry with departure_airport and arrival_airport.",
      chosen.map((item) => item.leg)
    );
  }
  if (!chosen[0].leg.departureAirport || !chosen[0].leg.arrivalAirport) {
    throw new FlightRouteError(
      "Nothing was added. Flighty found a flight but its airports could not be read, so it cannot be checked. Add it in the Flighty app."
    );
  }
  return chosen[0];
}
