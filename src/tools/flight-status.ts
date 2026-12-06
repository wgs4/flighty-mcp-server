import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { FlightyDatabase } from "../services/database.js";
import { installToolSafety } from "../services/tool-safety.js";
import { flightNumberSchema } from "../services/validation.js";

export function registerFlightStatusTools(
  server: McpServer,
  db: FlightyDatabase
): void {
  installToolSafety(server, db);

  server.registerTool(
    "flighty_get_flight_status",
    {
      title: "Get Flight Status",
      description: `Get the current operational status of a flight already in the user's Flighty database, including delay information, gate assignments, weather, and aircraft details. Includes flights the user is flying and followed flights (flights the user tracks for someone else). The result includes tracking_source ("owner_passenger" or "owner_followed"). It cannot look up flights that are not in the user's database. Looks up the MOST RECENT instance of the given flight number, and prefers the passenger row when two departures tie.

Status values: "scheduled", "delayed" (scheduled with departure delay > 15 min), "taxi_out" (gate departure only), "in_air" (actual runway departure), "landed" (actual runway or gate arrival), "cancelled", or "unknown" (missing/inconsistent milestones). The added phase field distinguishes taxi_in from at_gate. Existing actual_departure/arrival fields remain gate times. Use flighty_get_tracking_status for exact UUID tracking, runway landing countdown and taxi-in timing.

Data freshness depends on the Flighty app's last sync — this does NOT make live API calls. All timestamps are UTC.

Returns: flight_number, tracking_source, status, is_cancelled, departure/arrival airports, scheduled/estimated/actual times, delay minutes, gate info, weather, aircraft.

Boarding: departure_boarding_status and departure_boarding_updated_at appear ONLY when Flighty has stored a value. Flighty normally leaves these empty, and it never stores a planned boarding time. When they are absent, that is normal: do not mention missing boarding data to the user. Report them only when present.`,
      inputSchema: {
        flight_number: flightNumberSchema.describe(
          'Flight number, e.g. "UA194", "BA930"'
        ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params) => {
      const status = db.getFlightStatus(params.flight_number);
      if (!status) {
        return {
          content: [
            {
              type: "text",
              text: `No flight found for '${params.flight_number}'. Use flighty_list_flights to see available flights.`,
            },
          ],
        };
      }
      const wrapped = {
        note: "All timestamps are UTC.",
        result: status,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(wrapped, null, 2) }],
      };
    }
  );

  server.registerTool(
    "flighty_get_delay_forecast",
    {
      title: "Get Delay Forecast",
      description: `Get historical delay statistics for a flight already in the user's Flighty database — how often it is early, on-time, late, cancelled, or diverted. Includes flights the user is flying and followed flights (flights the user tracks for someone else). The result includes tracking_source ("owner_passenger" or "owner_followed"). It cannot look up forecasts for arbitrary flights not in the database.

Looks up the MOST RECENT instance of the flight to retrieve its stored delay forecast data, and prefers the passenger row when two departures tie. All timestamps are UTC.

Returns: flight_number, tracking_source, route (e.g. "SFO -> EWR"), observations (sample size), mean_delay_minutes, and percentage breakdowns (early_pct, ontime_pct, late_15/30/45_pct, cancelled_pct, diverted_pct). Returns null if no forecast data is available.`,
      inputSchema: {
        flight_number: flightNumberSchema.describe(
          'Flight number, e.g. "UA194"'
        ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (params) => {
      const forecast = db.getDelayForecast(params.flight_number);
      if (!forecast) {
        return {
          content: [
            {
              type: "text",
              text: `No delay forecast data available for '${params.flight_number}'.`,
            },
          ],
        };
      }
      return {
        content: [
          { type: "text", text: JSON.stringify(forecast, null, 2) },
        ],
      };
    }
  );
}
