import { z } from "zod";

// SwiftProtobuf RemoteTicket enums in wire order. Zero is a real value.
export const positions = ["aisle", "middle", "window", "jumpSeat", "pilot", "captain"] as const;
export const cabins = ["economy", "premiumEconomy", "business", "first", "crew", "privateJet"] as const;
export const reasons = ["leisure", "business", "crew"] as const;
export const seatNumber = z.string().regex(/^[1-9][0-9]{0,2}[A-Za-z]$/, "Use a row and letter, e.g. 12A.");
export const ticketSchema = z.object({
  seatNumber,
  seatPosition: z.enum(positions).nullable(),
  cabinClass: z.enum(cabins).nullable(),
  flightReason: z.enum(reasons).nullable(),
  pnr: z.string().max(128).nullable(),
});
export type Ticket = z.infer<typeof ticketSchema>;
