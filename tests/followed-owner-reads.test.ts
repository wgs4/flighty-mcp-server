import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync as Database } from "node:sqlite";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { FlightyDatabase } from "../src/services/database.js";
import type {
  DelayForecastRecord,
  FlightRecord,
  FlightStatusRecord,
} from "../src/types.js";
import { registerFlightTools } from "../src/tools/flights.js";
import { registerFlightStatusTools } from "../src/tools/flight-status.js";
import { fixtureTempRoot, trashFixture } from "./fixture/lifecycle.mjs";

// Black-box tests for owner-followed rows in the four local read tools.
// The synthetic database is built here (owner + one friend) rather than using
// the shared fixture so every scenario is explicit and independent.
const NOW = Date.parse("2026-12-06T12:00:00.000Z");
const NOW_SECONDS = Math.floor(NOW / 1000);
const HOUR_SECONDS = 60 * 60;
const at = (hoursFromNow: number) =>
  NOW_SECONDS + Math.round(hoursFromNow * HOUR_SECONDS);

const OWNER = "11111111-1111-4111-8111-111111111111";
const FRIEND = "22222222-2222-4222-8222-222222222222";

const id = (suffix: number) =>
  `abcd0000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;

const BASELINE = id(1);
const PASSENGER = id(2);
const FOLLOWED = id(3);
const MANUAL_FOLLOWED = id(4);
const OUT_PAST = id(5);
const OUT_FUTURE = id(6);
const INSIDE = id(7);
const FRIEND_PASSENGER = id(8);
const FRIEND_FOLLOWED = id(9);
const BOTH_ROWS = id(10);
const NEXT_FOLLOWED = id(11);
const PAGE_A = id(12);
const PAGE_B = id(13);
const PAGE_C = id(14);
const DELETED_FOLLOWED = id(15);
const KEPT_PASSENGER = id(16);
const NUMBER_770 = id(17);
const LAST_YEAR_770 = id(18);
const TODAY_770 = id(19);
const TIE_PASSENGER = id(20);
const TIE_FOLLOWED = id(21);
const FRIEND_999 = id(22);

type StatusWithTracking = FlightStatusRecord & {
  tracking_source?: "owner_passenger" | "owner_followed";
};
type ForecastWithTracking = DelayForecastRecord & {
  tracking_source?: "owner_passenger" | "owner_followed";
};

const flightColumns = `
  id TEXT, number TEXT, airlineId TEXT, departureAirportId TEXT, scheduledArrivalAirportId TEXT,
  departureTerminal TEXT, departureGate TEXT,
  departureScheduleGateOriginal INTEGER, departureScheduleGateEstimated INTEGER, departureScheduleGateActual INTEGER,
  departureScheduleRunwayOriginal INTEGER, departureScheduleRunwayEstimated INTEGER, departureScheduleRunwayActual INTEGER,
  arrivalTerminal TEXT, arrivalGate TEXT, arrivalBaggageBelt TEXT,
  arrivalScheduleGateOriginal INTEGER, arrivalScheduleGateEstimated INTEGER, arrivalScheduleGateActual INTEGER,
  arrivalScheduleRunwayOriginal INTEGER, arrivalScheduleRunwayEstimated INTEGER, arrivalScheduleRunwayActual INTEGER,
  isCancelled INTEGER, distance REAL, equipmentTailNumber TEXT, equipmentModelName TEXT,
  equipmentManufacturer TEXT, equipmentPlaneName TEXT, equipmentCruisingSpeed REAL,
  arrivalWeatherConditionName TEXT, arrivalWeatherTemperature REAL,
  delayForecastDelayMean REAL, delayForecastObservations INTEGER, delayForecastEarlyCount INTEGER,
  delayForecastOntimeCount INTEGER, delayForecastLate15Count INTEGER, delayForecastLate30Count INTEGER,
  delayForecastLate45Count INTEGER, delayForecastCanceledCount INTEGER, delayForecastDivertedCount INTEGER,
  checkInScheduleOpen INTEGER, checkInScheduleClose INTEGER, deleted INTEGER`;

interface SyntheticDatabase {
  directory: string;
  mainPath: string;
  legacyPath: string;
  sql: Database;
  db: FlightyDatabase;
}

interface InsertFlightOptions {
  number?: string;
  departureTs: number;
  departureAirport?: string;
  arrivalAirport?: string;
  observations?: number;
  table?: "Flight" | "ManualFlight";
}

interface LinkOptions {
  userId?: string;
  passenger?: 0 | 1;
  deleted?: number | null;
  manual?: boolean;
}

function createJwt(subject: string): string {
  const payload = Buffer.from(JSON.stringify({ sub: subject })).toString(
    "base64url"
  );
  return `header.${payload}.signature`;
}

function createSyntheticDatabase(): SyntheticDatabase {
  const directory = mkdtempSync(
    join(fixtureTempRoot(), "flighty-followed-reads-")
  );
  const mainPath = join(directory, "MainFlightyDatabase.db");
  const legacyPath = join(directory, "Flighty.sqlite");
  const sql = new Database(mainPath);
  sql.exec(`
    CREATE TABLE Account (authToken TEXT);
    CREATE TABLE SyncInfo (nextURL TEXT, lastSync INTEGER);
    CREATE TABLE Flight (${flightColumns});
    CREATE TABLE ManualFlight (${flightColumns});
    CREATE TABLE UserFlight (userId TEXT, flightId TEXT, importSource TEXT, deleted INTEGER, isMyFlight INTEGER);
    CREATE TABLE UserManualFlight (userId TEXT, flightId TEXT, importSource TEXT, deleted INTEGER, isMyFlight INTEGER);
    CREATE TABLE Airport (id TEXT, name TEXT, iata TEXT, icao TEXT, city TEXT, country TEXT, countryCode TEXT,
      timeZoneIdentifier TEXT, latitude REAL, longitude REAL, website TEXT, relevance INTEGER, deleted INTEGER);
    CREATE TABLE Airline (id TEXT, name TEXT, iata TEXT, icao TEXT, alliance TEXT, website TEXT,
      callsign TEXT, formattedPhone TEXT, relevance INTEGER, deleted INTEGER);
    CREATE TABLE Ticket (flightId TEXT, userId TEXT, seatNumber TEXT, seatPosition TEXT,
      cabinClass TEXT, pnr TEXT, flightReason TEXT);
    CREATE TABLE Profile (userId TEXT, fullName TEXT, firstName TEXT);
  `);
  const legacy = new Database(legacyPath);
  legacy.exec("CREATE TABLE ZUSER (ZTOKEN TEXT)");
  legacy.close();

  sql.prepare("INSERT INTO Account (authToken) VALUES (?)").run(
    createJwt(OWNER)
  );
  sql.prepare("INSERT INTO SyncInfo (nextURL, lastSync) VALUES (?, ?)").run(
    "https://sync.flightyapp.com/synthetic-fixture",
    NOW_SECONDS
  );

  const airports: Array<[string, string, string, string, string, string, string]> = [
    ["jfk", "John F. Kennedy International Airport", "JFK", "KJFK", "New York", "United States", "US"],
    ["lax", "Los Angeles International Airport", "LAX", "KLAX", "Los Angeles", "United States", "US"],
    ["ord", "O'Hare International Airport", "ORD", "KORD", "Chicago", "United States", "US"],
  ];
  for (const [airportId, name, iata, icao, city, country, countryCode] of airports) {
    sql.prepare(
      `INSERT INTO Airport (id, name, iata, icao, city, country, countryCode,
        timeZoneIdentifier, latitude, longitude, website, relevance, deleted)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'America/New_York', 0, 0, NULL, 100, NULL)`
    ).run(airportId, name, iata, icao, city, country, countryCode);
  }
  sql.prepare(
    `INSERT INTO Airline (id, name, iata, icao, alliance, website, callsign,
      formattedPhone, relevance, deleted)
     VALUES ('airline-aa', 'American Airlines', 'AA', 'AAL', 'oneworld', NULL, 'AMERICAN', NULL, 100, NULL)`
  ).run();
  sql.prepare("INSERT INTO Profile (userId, fullName, firstName) VALUES (?, ?, ?)").run(
    OWNER,
    "Synthetic Owner",
    "Owner"
  );
  sql.prepare("INSERT INTO Profile (userId, fullName, firstName) VALUES (?, ?, ?)").run(
    FRIEND,
    "Synthetic Friend",
    "Friend"
  );

  return {
    directory,
    mainPath,
    legacyPath,
    sql,
    db: new FlightyDatabase(mainPath, legacyPath),
  };
}

let fixture: SyntheticDatabase;
let sql: Database;
let db: FlightyDatabase;

function insertFlight(flightId: string, options: InsertFlightOptions): void {
  const departure = options.departureTs;
  const hasForecast = (options.observations ?? 0) > 0;
  const row: Record<string, string | number | null> = {
    id: flightId,
    number: options.number ?? "100",
    airlineId: "airline-aa",
    departureAirportId: options.departureAirport ?? "jfk",
    scheduledArrivalAirportId: options.arrivalAirport ?? "lax",
    departureTerminal: "1",
    departureGate: "A1",
    departureScheduleGateOriginal: departure,
    departureScheduleGateEstimated: departure + 900,
    departureScheduleGateActual: null,
    departureScheduleRunwayOriginal: departure + 300,
    departureScheduleRunwayEstimated: null,
    departureScheduleRunwayActual: null,
    arrivalTerminal: "2",
    arrivalGate: "B2",
    arrivalBaggageBelt: "3",
    arrivalScheduleGateOriginal: departure + 7200,
    arrivalScheduleGateEstimated: departure + 7200,
    arrivalScheduleGateActual: null,
    arrivalScheduleRunwayOriginal: departure + 6900,
    arrivalScheduleRunwayEstimated: null,
    arrivalScheduleRunwayActual: null,
    isCancelled: 0,
    distance: 1000,
    equipmentTailNumber: "N123AA",
    equipmentModelName: "A320",
    equipmentManufacturer: "Airbus",
    equipmentPlaneName: "Airbus A320",
    equipmentCruisingSpeed: 840,
    arrivalWeatherConditionName: "Clear",
    arrivalWeatherTemperature: 20,
    delayForecastDelayMean: hasForecast ? 5 : null,
    delayForecastObservations: options.observations ?? 0,
    delayForecastEarlyCount: hasForecast ? 10 : null,
    delayForecastOntimeCount: hasForecast ? 70 : null,
    delayForecastLate15Count: hasForecast ? 10 : null,
    delayForecastLate30Count: hasForecast ? 5 : null,
    delayForecastLate45Count: hasForecast ? 3 : null,
    delayForecastCanceledCount: hasForecast ? 1 : null,
    delayForecastDivertedCount: hasForecast ? 1 : null,
    checkInScheduleOpen: null,
    checkInScheduleClose: null,
    deleted: null,
  };
  const keys = Object.keys(row);
  sql
    .prepare(
      `INSERT INTO ${options.table ?? "Flight"} (${keys.join(", ")}) VALUES (${keys
        .map(() => "?")
        .join(", ")})`
    )
    .run(...Object.values(row));
}

function link(flightId: string, options: LinkOptions = {}): void {
  const table = options.manual ? "UserManualFlight" : "UserFlight";
  sql
    .prepare(
      `INSERT INTO ${table} (userId, flightId, importSource, deleted, isMyFlight)
       VALUES (?, ?, 'synthetic', ?, ?)`
    )
    .run(
      options.userId ?? OWNER,
      flightId,
      options.deleted ?? null,
      options.passenger ?? 1
    );
}

function idsOf(flights: FlightRecord[]): string[] {
  return flights.map((flight) => flight.id);
}

beforeEach(() => {
  fixture = createSyntheticDatabase();
  sql = fixture.sql;
  db = fixture.db;
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  // A settled owner passenger flight keeps JWT owner resolution deterministic
  // in every scenario without entering the ±24h current-flight window.
  insertFlight(BASELINE, { number: "101", departureTs: at(-240) });
  link(BASELINE);
});

afterEach(() => {
  vi.restoreAllMocks();
  sql.close();
  trashFixture(fixture.directory);
});

describe("currentFlights includes only the owner's passenger and followed rows", () => {
  it("returns passenger and followed flights in the ±24h window, sorted by departure", () => {
    insertFlight(FOLLOWED, { number: "500", departureTs: at(-3) });
    link(FOLLOWED, { passenger: 0 });
    insertFlight(PASSENGER, { number: "120", departureTs: at(2) });
    link(PASSENGER);
    insertFlight(MANUAL_FOLLOWED, {
      number: "1085",
      departureTs: at(4),
      table: "ManualFlight",
    });
    link(MANUAL_FOLLOWED, { passenger: 0, manual: true });

    const flights = db.currentFlights({ limit: 10 });

    expect(idsOf(flights)).toEqual([FOLLOWED, PASSENGER, MANUAL_FOLLOWED]);
    expect(flights.map((flight) => flight.tracking_source)).toEqual([
      "owner_followed",
      "owner_passenger",
      "owner_followed",
    ]);
    expect(
      flights.map((flight) => flight.departureScheduleGateOriginal)
    ).toEqual([
      new Date(at(-3) * 1000).toISOString(),
      new Date(at(2) * 1000).toISOString(),
      new Date(at(4) * 1000).toISOString(),
    ]);
  });

  it("excludes owner flights outside the ±24h window", () => {
    insertFlight(OUT_PAST, { number: "201", departureTs: at(-25) });
    link(OUT_PAST);
    insertFlight(OUT_FUTURE, { number: "202", departureTs: at(25) });
    link(OUT_FUTURE, { passenger: 0 });
    insertFlight(INSIDE, { number: "203", departureTs: at(1) });
    link(INSIDE);

    expect(idsOf(db.currentFlights({ limit: 10 }))).toEqual([INSIDE]);
  });

  it("never returns a friend's passenger or followed flights", () => {
    insertFlight(PASSENGER, { number: "301", departureTs: at(-1) });
    link(PASSENGER);
    insertFlight(FRIEND_PASSENGER, { number: "302", departureTs: at(1) });
    link(FRIEND_PASSENGER, { userId: FRIEND, passenger: 1 });
    insertFlight(FRIEND_FOLLOWED, { number: "303", departureTs: at(2) });
    link(FRIEND_FOLLOWED, { userId: FRIEND, passenger: 0 });

    expect(idsOf(db.currentFlights({ limit: 10 }))).toEqual([PASSENGER]);
  });

  it("returns one passenger record when both owner rows exist for the same flight id", () => {
    insertFlight(BOTH_ROWS, { number: "401", departureTs: at(-1) });
    link(BOTH_ROWS, { passenger: 1 });
    link(BOTH_ROWS, { passenger: 0 });
    insertFlight(NEXT_FOLLOWED, { number: "402", departureTs: at(2) });
    link(NEXT_FOLLOWED, { passenger: 0 });

    const flights = db.currentFlights({ limit: 10 });

    expect(idsOf(flights)).toEqual([BOTH_ROWS, NEXT_FOLLOWED]);
    expect(flights).toHaveLength(2);
    expect(flights[0].tracking_source).toBe("owner_passenger");
    expect(flights[1].tracking_source).toBe("owner_followed");
  });

  it("applies pagination after deduplicating the owner's followed rows", () => {
    insertFlight(PAGE_A, { number: "501", departureTs: at(-3) });
    link(PAGE_A, { passenger: 1 });
    link(PAGE_A, { passenger: 0 });
    insertFlight(PAGE_B, { number: "502", departureTs: at(-1) });
    link(PAGE_B);
    insertFlight(PAGE_C, { number: "503", departureTs: at(2) });
    link(PAGE_C, { passenger: 0 });

    const secondUniqueFlight = db.currentFlights({ limit: 1, offset: 1 });
    expect(idsOf(secondUniqueFlight)).toEqual([PAGE_B]);
    expect(secondUniqueFlight).toHaveLength(1);
    expect(secondUniqueFlight[0].tracking_source).toBe("owner_passenger");

    const firstTwo = db.currentFlights({ limit: 2 });
    expect(idsOf(firstTwo)).toEqual([PAGE_A, PAGE_B]);
    expect(firstTwo[0].tracking_source).toBe("owner_passenger");
  });

  it("excludes deleted followed rows", () => {
    insertFlight(DELETED_FOLLOWED, { number: "601", departureTs: at(1) });
    link(DELETED_FOLLOWED, { passenger: 0, deleted: 1 });
    insertFlight(KEPT_PASSENGER, { number: "602", departureTs: at(2) });
    link(KEPT_PASSENGER);

    expect(idsOf(db.currentFlights({ limit: 10 }))).toEqual([KEPT_PASSENGER]);
  });
});

describe("getFlight resolves owner followed rows", () => {
  it("finds a followed-only flight by flight_id with tracking_source owner_followed", () => {
    insertFlight(FOLLOWED, { number: "700", departureTs: at(3) });
    link(FOLLOWED, { passenger: 0 });

    const flight = db.getFlight({ flight_id: FOLLOWED });

    expect(flight).not.toBeNull();
    expect(flight!.id).toBe(FOLLOWED);
    expect(flight!.tracking_source).toBe("owner_followed");
  });

  it("prefers the passenger row when a flight_id has both owner rows", () => {
    insertFlight(BOTH_ROWS, { number: "701", departureTs: at(1) });
    link(BOTH_ROWS, { passenger: 1 });
    link(BOTH_ROWS, { passenger: 0 });

    const flight = db.getFlight({ flight_id: BOTH_ROWS });

    expect(flight).not.toBeNull();
    expect(flight!.id).toBe(BOTH_ROWS);
    expect(flight!.tracking_source).toBe("owner_passenger");
  });

  it("returns null for a friend-only flight_id", () => {
    insertFlight(FRIEND_PASSENGER, { number: "702", departureTs: at(1) });
    link(FRIEND_PASSENGER, { userId: FRIEND, passenger: 1 });
    insertFlight(FRIEND_FOLLOWED, { number: "703", departureTs: at(2) });
    link(FRIEND_FOLLOWED, { userId: FRIEND, passenger: 0 });

    expect(db.getFlight({ flight_id: FRIEND_PASSENGER })).toBeNull();
    expect(db.getFlight({ flight_id: FRIEND_FOLLOWED })).toBeNull();
  });

  it("finds a followed-only flight by AA770 and by 770", () => {
    insertFlight(NUMBER_770, { number: "770", departureTs: at(2) });
    link(NUMBER_770, { passenger: 0 });

    const byAirlineAndNumber = db.getFlight({ flight_number: "AA770" });
    const byNumberOnly = db.getFlight({ flight_number: "770" });

    expect(byAirlineAndNumber).not.toBeNull();
    expect(byAirlineAndNumber!.id).toBe(NUMBER_770);
    expect(byAirlineAndNumber!.tracking_source).toBe("owner_followed");
    expect(byNumberOnly).not.toBeNull();
    expect(byNumberOnly!.id).toBe(NUMBER_770);
    expect(byNumberOnly!.tracking_source).toBe("owner_followed");
  });

  it("returns today's followed instance over last year's passenger instance for the same number", () => {
    insertFlight(LAST_YEAR_770, {
      number: "770",
      departureTs: at(-365 * 24),
    });
    link(LAST_YEAR_770, { passenger: 1 });
    insertFlight(TODAY_770, { number: "770", departureTs: at(2) });
    link(TODAY_770, { passenger: 0 });

    const flight = db.getFlight({ flight_number: "AA770" });
    expect(flight).not.toBeNull();
    expect(flight!.id).toBe(TODAY_770);
    expect(flight!.tracking_source).toBe("owner_followed");

    const status = db.getFlightStatus("AA770") as StatusWithTracking | null;
    expect(status).not.toBeNull();
    expect(status!.tracking_source).toBe("owner_followed");
    expect(status!.scheduled_departure).toBe(
      new Date(at(2) * 1000).toISOString()
    );
  });

  it("prefers the passenger row on an exact departure tie for one flight number", () => {
    insertFlight(TIE_PASSENGER, { number: "770", departureTs: at(2) });
    link(TIE_PASSENGER, { passenger: 1 });
    insertFlight(TIE_FOLLOWED, { number: "770", departureTs: at(2) });
    link(TIE_FOLLOWED, { passenger: 0 });

    const flight = db.getFlight({ flight_number: "AA770" });

    expect(flight).not.toBeNull();
    expect(flight!.id).toBe(TIE_PASSENGER);
    expect(flight!.tracking_source).toBe("owner_passenger");
  });
});

describe("flight status and delay forecast resolve owner followed rows", () => {
  it("returns tracking_source owner_followed for a followed-only flight status", () => {
    insertFlight(FOLLOWED, { number: "770", departureTs: at(2) });
    link(FOLLOWED, { passenger: 0 });

    const byAirlineAndNumber = db.getFlightStatus(
      "AA770"
    ) as StatusWithTracking | null;
    const byNumberOnly = db.getFlightStatus("770") as StatusWithTracking | null;

    expect(byAirlineAndNumber).not.toBeNull();
    expect(byAirlineAndNumber!.flight_number).toBe("770");
    expect(byAirlineAndNumber!.tracking_source).toBe("owner_followed");
    expect(byNumberOnly).not.toBeNull();
    expect(byNumberOnly!.tracking_source).toBe("owner_followed");
  });

  it("returns percentages and tracking_source for a followed-only delay forecast", () => {
    insertFlight(FOLLOWED, {
      number: "770",
      departureTs: at(2),
      observations: 100,
    });
    link(FOLLOWED, { passenger: 0 });

    const forecast = db.getDelayForecast(
      "AA770"
    ) as ForecastWithTracking | null;

    expect(forecast).not.toBeNull();
    expect(forecast).toMatchObject({
      flight_number: "770",
      observations: 100,
      early_pct: 10,
      ontime_pct: 70,
      late_15_pct: 10,
      late_30_pct: 5,
      late_45_pct: 3,
      cancelled_pct: 1,
      diverted_pct: 1,
      tracking_source: "owner_followed",
    });
    expect(db.getDelayForecast("770")).toEqual(forecast);
  });

  it("returns null when the only matching rows belong to a friend", () => {
    insertFlight(FRIEND_999, {
      number: "999",
      departureTs: at(2),
      observations: 100,
    });
    link(FRIEND_999, { userId: FRIEND, passenger: 1 });
    link(FRIEND_999, { userId: FRIEND, passenger: 0 });

    expect(db.getFlight({ flight_number: "AA999" })).toBeNull();
    expect(db.getFlightStatus("AA999")).toBeNull();
    expect(db.getDelayForecast("AA999")).toBeNull();
  });
});

describe("unchanged local read contracts", () => {
  it("keeps owner-followed flights out of listFlights", () => {
    insertFlight(PASSENGER, { number: "801", departureTs: at(-2) });
    link(PASSENGER, { passenger: 1 });
    insertFlight(FOLLOWED, { number: "802", departureTs: at(3) });
    link(FOLLOWED, { passenger: 0 });

    const flights = db.listFlights();

    expect(idsOf(flights)).toContain(BASELINE);
    expect(idsOf(flights)).toContain(PASSENGER);
    expect(idsOf(flights)).not.toContain(FOLLOWED);
  });
});

describe("tool descriptions", () => {
  it("document followed flights and tracking_source for all four read tools", () => {
    const entries = new Map<string, { description?: string }>();
    const server = {
      registerTool(
        name: string,
        config: { description?: string }
      ): void {
        entries.set(name, config);
      },
    } as unknown as McpServer;

    registerFlightTools(server, db);
    registerFlightStatusTools(server, db);

    const toolNames = [
      "flighty_current_flights",
      "flighty_get_flight",
      "flighty_get_flight_status",
      "flighty_get_delay_forecast",
    ];
    for (const toolName of toolNames) {
      const description = entries.get(toolName)?.description ?? "";
      expect(description).toMatch(/\bfollowed\b/i);
      expect(description).toContain("tracking_source");
    }
    expect(entries.get("flighty_get_flight_status")?.description).not.toMatch(
      /This only works for flights the user has added/i
    );
  });
});

describe("getFlightStatus boarding fields appear only when stored", () => {
  const addBoardingColumns = () =>
    sql.exec(
      "ALTER TABLE Flight ADD COLUMN departureBoardingStatus TEXT; ALTER TABLE Flight ADD COLUMN departureBoardingLastUpdated INTEGER;"
    );
  const setBoarding = (flightId: string, status: string | null, updated: number | null) =>
    sql
      .prepare("UPDATE Flight SET departureBoardingStatus = ?, departureBoardingLastUpdated = ? WHERE id = ?")
      .run(status, updated, flightId);

  it("omits both keys when the columns are blank", () => {
    addBoardingColumns();
    insertFlight(FOLLOWED, { number: "500", departureTs: at(3) });
    link(FOLLOWED, { passenger: 0 });
    setBoarding(FOLLOWED, "  ", null);

    const status = db.getFlightStatus("AA500")!;
    expect(status).not.toHaveProperty("departure_boarding_status");
    expect(status).not.toHaveProperty("departure_boarding_updated_at");
  });

  it("omits both keys when the columns do not exist", () => {
    insertFlight(FOLLOWED, { number: "500", departureTs: at(3) });
    link(FOLLOWED, { passenger: 0 });

    const status = db.getFlightStatus("AA500")!;
    expect(status.flight_number).toBe("500");
    expect(status).not.toHaveProperty("departure_boarding_status");
  });

  it("returns trimmed status and ISO update time when present", () => {
    addBoardingColumns();
    insertFlight(FOLLOWED, { number: "500", departureTs: at(3) });
    link(FOLLOWED, { passenger: 0 });
    setBoarding(FOLLOWED, " Boarding ", NOW_SECONDS - 60);

    const status = db.getFlightStatus("AA500")!;
    expect(status.departure_boarding_status).toBe("Boarding");
    expect(status.departure_boarding_updated_at).toBe("2026-12-06T11:59:00.000Z");
  });

  it("returns the status alone when only the status is stored", () => {
    addBoardingColumns();
    insertFlight(PASSENGER, { number: "120", departureTs: at(1) });
    link(PASSENGER);
    setBoarding(PASSENGER, "Final call", 0);

    const status = db.getFlightStatus("AA120")!;
    expect(status.departure_boarding_status).toBe("Final call");
    expect(status).not.toHaveProperty("departure_boarding_updated_at");
  });

  it("tool description says absent boarding fields are normal and not to report them", () => {
    const entries = new Map<string, { description?: string }>();
    const server = {
      registerTool(name: string, config: { description?: string }): void {
        entries.set(name, config);
      },
    } as unknown as McpServer;
    registerFlightStatusTools(server, db);
    const description = entries.get("flighty_get_flight_status")?.description ?? "";
    expect(description).toContain("departure_boarding_status");
    expect(description).toMatch(/do not mention missing boarding data/i);
  });
});
