import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { readJwtSubject } from "./auth-token.js";
import { assertUuid, InputBoundsError, UUID_PATTERN } from "./bounds.js";
import { ticketSchema } from "./ticket.js";

const storedRow = ticketSchema.extend({
  seatNumber: z.string().max(32).nullable(),
  flightId: z.string(), userId: z.string(), accountId: z.number().int(),
  ticketUpdated: z.number().nullable(), departure: z.number(), number: z.string(),
  airline: z.string(), origin: z.string(), destination: z.string(),
});

// Use one read snapshot and the very same account for the association, ticket,
// sync cursor and outgoing JWT. No legacy fallback, delegation or cached JWT.
export function readSeatTarget(dbPath: string, flightId: string) {
  assertUuid(flightId, "Flight id");
  const unavailable = new InputBoundsError(
    "Seat changes require one active signed-in passenger flight and a current local sync. Open Flighty and check the exact UUID."
  );
  if (process.env.FLIGHTY_OWNER_USER_ID?.trim()) throw unavailable;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=1000; BEGIN");
    const accounts = db.prepare(`
      SELECT a.id, a.authToken, s.nextURL, s.lastSync FROM Account a
      JOIN SyncInfo s ON s.accountId = a.id
      WHERE a.rawKind = 'main' AND a.rawStatus = 'enabled' AND a.delegatedUserId IS NULL
        AND (SELECT count(*) FROM Account WHERE rawKind = 'main' AND rawStatus = 'enabled') = 1
        AND NOT EXISTS (SELECT 1 FROM SyncableChanges WHERE accountId = a.id)
      LIMIT 2`).all();
    const account = accounts[0];
    if (accounts.length !== 1 || typeof account.authToken !== "string" ||
        typeof account.nextURL !== "string" || typeof account.lastSync !== "number") throw unavailable;
    const age = Date.now() / 1000 - account.lastSync;
    if (age < -60 || age > 900) throw unavailable;
    const owner = readJwtSubject(account.authToken);
    if (!owner || !UUID_PATTERN.test(owner)) throw unavailable;
    const rows = db.prepare(`
      SELECT uf.flightId, uf.userId, uf.accountId, f.number, f.departureScheduleGateOriginal AS departure,
             al.iata AS airline, dep.iata AS origin, arr.iata AS destination,
             t.seatNumber, t.seatPosition, t.cabinClass, t.pnr, t.flightReason, t.lastUpdated AS ticketUpdated
      FROM UserFlight uf
      JOIN Flight f ON f.id = uf.flightId AND f.accountId = uf.accountId
      JOIN Airline al ON al.id = f.airlineId
      JOIN Airport dep ON dep.id = f.departureAirportId
      JOIN Airport arr ON arr.id = f.scheduledArrivalAirportId
      LEFT JOIN Ticket t ON t.accountId = uf.accountId AND t.userId = uf.userId COLLATE NOCASE
                        AND t.flightId = uf.flightId COLLATE NOCASE
      WHERE uf.accountId = ? AND uf.userId = ? COLLATE NOCASE AND uf.flightId = ? COLLATE NOCASE
        AND uf.isMyFlight = 1 AND uf.isRandom = 0 AND uf.isProUpgrade = 0
        AND uf.deleted IS NULL AND f.deleted IS NULL AND t.deleted IS NULL
      LIMIT 2`).all(account.id, owner, flightId);
    const row = storedRow.safeParse(rows[0]);
    if (rows.length !== 1 || !row.success || row.data.flightId.toLowerCase() !== flightId.toLowerCase()) {
      throw unavailable;
    }
    return { flight: row.data, token: account.authToken, syncUrl: account.nextURL };
  } finally {
    db.close();
  }
}
export type SeatTarget = ReturnType<typeof readSeatTarget>;
