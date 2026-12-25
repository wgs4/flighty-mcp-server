import type { FlightLeg } from "../src/services/flight-search.js";

export function leg(serverUuid: string, overrides: Partial<FlightLeg> = {}): FlightLeg {
  return { serverUuid, departureAirport: "AAA", arrivalAirport: "BBB",
    departureTime: "2027-01-01T12:00:00.000Z", departureTimezone: "UTC", ...overrides };
}

// Synthetic Flighty protobuf search responses.
function varint(value: number): Buffer {
  const bytes: number[] = [];
  for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) | 128);
  return Buffer.from([...bytes, value]);
}
export const message = (field: number, ...parts: Buffer[]) => {
  const data = Buffer.concat(parts);
  return Buffer.concat([varint(field * 8 + 2), varint(data.length), data]);
};
export const text = (field: number, value: string) => message(field, Buffer.from(value));
export const number = (field: number, value: number) => Buffer.concat([varint(field * 8), varint(value)]);
/** A search response holding one leg with this id. */
export const searchBody = (serverUuid: string) => new Uint8Array(message(2, message(1, text(1, serverUuid),
  message(2, message(1, text(3, "AAA"))), message(3, message(1, text(3, "BBB"))))));
