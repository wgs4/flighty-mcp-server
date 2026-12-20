import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { InputBoundsError, UUID_PATTERN } from "../services/bounds.js";
import { RequestSafetyError, type FlightyApi } from "../services/flighty-api.js";
import { seatConfirmation } from "../services/seat-confirm.js";
import { readSeatTarget } from "../services/seat.js";
import { cabins, seatNumber, type Ticket } from "../services/ticket.js";

const schema = z.object({
  flight_id: z.string().regex(UUID_PATTERN).describe("Exact UUID of your own passenger flight."),
  seat_number: seatNumber,
  seat_position: z.enum(["window", "middle", "aisle"]).optional(),
  cabin_class: z.enum(cabins).optional(),
  confirm_code: z.string().regex(/^[a-f0-9]{32}$/).optional(),
});

export function registerSeatTool(server: McpServer, dbPath: string, api: Pick<FlightyApi, "setSeat">): void {
  server.registerTool("flighty_set_seat", {
    title: "Set Flighty Seat",
    description: "Edit the signed-in passenger's Flighty ticket only. This does not change an airline reservation. " +
      "Preview with flight_id and seat_number, optionally seat_position and cabin_class. Omitted fields are preserved. " +
      "Repeat the same arguments with the one-time confirm_code within five minutes to submit for device sync. " +
      "Check flighty_get_flight after Flighty syncs before retrying.",
    inputSchema: schema.shape,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  }, async (args) => {
    const error = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
    try {
      const input = schema.parse(args);
      const target = readSeatTarget(dbPath, input.flight_id);
      const f = target.flight;
      const ticket: Ticket = {
        seatNumber: input.seat_number.toUpperCase(),
        seatPosition: input.seat_position ?? f.seatPosition,
        cabinClass: input.cabin_class ?? f.cabinClass,
        flightReason: f.flightReason, pnr: f.pnr,
      };
      const summary = {
        flight_id: f.flightId, flight_code: f.airline + f.number,
        origin: f.origin, destination: f.destination, departure_utc: new Date(f.departure * 1000).toISOString(),
        previous: { seat_number: f.seatNumber, seat_position: f.seatPosition, cabin_class: f.cabinClass },
        seat_number: ticket.seatNumber, seat_position: ticket.seatPosition, cabin_class: ticket.cabinClass,
      };
      const code = seatConfirmation(f.flightId, { flight: f, ticket }, input.confirm_code);
      if (!code) return error("Invalid, expired or changed seat preview. Request a new preview.");
      if (input.confirm_code) await api.setSeat(target, ticket);
      const result = input.confirm_code
        ? { ...summary, status: "submitted", message: "Check flighty_get_flight after Flighty syncs." }
        : { ...summary, status: "confirmation_required", confirm_code: code, expires_in_seconds: 300,
            message: "Nothing changed. Repeat the same request with confirm_code to submit." };
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    } catch (err) {
      if (err instanceof InputBoundsError || err instanceof RequestSafetyError) return error(err.message);
      return error("Seat change unavailable. Check Flighty and sync before retrying.");
    }
  });
}
