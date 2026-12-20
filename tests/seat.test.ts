import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { createFixture, IDS, SYNTHETIC_TOKEN } from "./fixture/create.mjs";
import { fixtureTempRoot, trashFixture } from "./fixture/lifecycle.mjs";
import { FlightyApi } from "../src/services/flighty-api.js";
import { loadRuntimePolicy } from "../src/services/policy.js";
import { readSeatTarget } from "../src/services/seat.js";
import { seatConfirmation } from "../src/services/seat-confirm.js";
import { registerSeatTool } from "../src/tools/seat.js";

const args = { flight_id: IDS.flight, seat_number: "12b" };
const endpoint = "https://api.flightyapp.com/v1/sync/full?cursor=fixture";
let fixture: ReturnType<typeof createFixture>;
let db: DatabaseSync;
const send = vi.fn(async (_url: string, _options: RequestInit) => new Response(null, { status: 204 }));
function client(mode = "seat-only") {
  return new FlightyApi({
    policy: loadRuntimePolicy({ FLIGHTY_READ_ONLY: mode }),
    getBuildToken: () => "fixture-build",
    readAuthToken: () => { throw new Error("No cached account"); },
    fetchImpl: send as typeof fetch,
  });
}
function call(input: Record<string, unknown>) {
  let handler: any;
  registerSeatTool({ registerTool: (_name: string, _config: unknown, fn: unknown) => { handler = fn; } } as any,
    fixture.mainPath, client());
  return handler(input);
}
async function preview(input = args) {
  const result = await call(input);
  expect(result.isError).toBeUndefined();
  expect(result.content[0].text).not.toMatch(/SYNTHETIC-PNR|cursor=|not-a-real-signature/);
  return JSON.parse(result.content[0].text).confirm_code;
}

beforeEach(() => {
  send.mockReset();
  fixture = createFixture(fixtureTempRoot());
  vi.stubEnv("HOME", fixture.home);
  db = new DatabaseSync(fixture.mainPath);
  db.exec(`
    ALTER TABLE Account ADD id INTEGER DEFAULT 1;
    ALTER TABLE Account ADD rawKind TEXT DEFAULT 'main';
    ALTER TABLE Account ADD rawStatus TEXT DEFAULT 'enabled';
    ALTER TABLE Account ADD delegatedUserId TEXT;
    ALTER TABLE SyncInfo ADD accountId INTEGER DEFAULT 1;
    UPDATE SyncInfo SET nextURL='${endpoint}', lastSync=unixepoch();
    CREATE TABLE SyncableChanges (accountId INTEGER);
    ALTER TABLE Flight ADD accountId INTEGER DEFAULT 1;
    ALTER TABLE UserFlight ADD accountId INTEGER DEFAULT 1;
    ALTER TABLE UserFlight ADD isRandom INTEGER DEFAULT 0;
    ALTER TABLE UserFlight ADD isProUpgrade INTEGER DEFAULT 0;
    ALTER TABLE Ticket ADD accountId INTEGER DEFAULT 1;
    ALTER TABLE Ticket ADD lastUpdated INTEGER DEFAULT 100;
    ALTER TABLE Ticket ADD deleted INTEGER;
    UPDATE Ticket SET flightReason='leisure';
  `);
});
afterEach(() => {
  db.close();
  vi.unstubAllEnvs();
  trashFixture(fixture.directory);
});

it("preserves the entire ticket, including explicit zero enums, across gateway calls", async () => {
  const confirm_code = await preview();
  expect(send).not.toHaveBeenCalled();
  const result = await call({ ...args, confirm_code });
  expect(result.content[0].text).toContain("submitted");
  expect((await call({ ...args, confirm_code })).isError).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
  const [url, options] = send.mock.calls[0];
  expect(url).toBe(endpoint + "&fast_flight_sync=true");
  expect(options).toMatchObject({ method: "POST", redirect: "error",
    headers: { Authorization: "Bearer " + SYNTHETIC_TOKEN, "Content-Type": "application/x-protobuf" } });
  const body = Buffer.from(options.body as Buffer);
  expect([...body.subarray(0, 3)]).toEqual([10, body.length - 2, 10]);
  const fields = Buffer.concat([Buffer.from([10, 36]), Buffer.from(IDS.flight),
    Buffer.from([18, 13]), Buffer.from("SYNTHETIC-PNR"), Buffer.from([26, 3, 49, 50, 66, 32, 2, 40, 0, 48, 0])]);
  expect(body.subarray(4 + body[3])).toEqual(Buffer.concat([Buffer.from([194, 1, fields.length]), fields]));
});

it("creates only the requested ticket fields when there is no ticket", async () => {
  db.exec("DELETE FROM Ticket");
  const change = { ...args, seat_position: "aisle", cabin_class: "business" };
  const confirm_code = await preview(change);
  const result = await call({ ...change, confirm_code });
  expect(result.isError).toBeUndefined();
  const body = Buffer.from(send.mock.calls[0][1].body as Buffer);
  expect(body.subarray(4 + body[3])).toEqual(Buffer.concat([
    Buffer.from([194, 1, 47, 10, 36]), Buffer.from(IDS.flight), Buffer.from([26, 3, 49, 50, 66, 32, 0, 40, 2]),
  ]));
});

it("preserves mixed-case UUID ticket fields and rejects tombstones and duplicates", async () => {
  const owner = "a1111111-1111-4111-8111-11111111111b";
  const token = `fixture.${Buffer.from(JSON.stringify({ sub: owner })).toString("base64url")}.fixture`;
  db.prepare("UPDATE Account SET authToken=?").run(token);
  db.prepare("UPDATE UserFlight SET userId=? WHERE userId=?").run(owner.toUpperCase(), IDS.owner);
  db.prepare("UPDATE Ticket SET userId=? WHERE userId=?").run(owner, IDS.owner);
  const target = readSeatTarget(fixture.mainPath, IDS.flight);
  expect(target.flight).toMatchObject({ pnr: "SYNTHETIC-PNR", seatPosition: "window", cabinClass: "economy", flightReason: "leisure" });
  const confirm_code = await preview();
  expect((await call({ ...args, confirm_code })).isError).toBeUndefined();
  expect(Buffer.from(send.mock.calls[0][1].body as Buffer).includes("SYNTHETIC-PNR")).toBe(true);
  db.exec("UPDATE Ticket SET deleted=1");
  expect((await call(args)).isError).toBe(true);
  db.exec("UPDATE Ticket SET deleted=NULL; INSERT INTO Ticket SELECT * FROM Ticket");
  expect((await call(args)).isError).toBe(true);
  expect(send).toHaveBeenCalledTimes(1);
});

it("waits briefly on a locked database then fails closed", async () => {
  db.exec("PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE");
  const start = Date.now();
  try {
    expect((await call(args)).isError).toBe(true);
    expect(Date.now() - start).toBeGreaterThanOrEqual(900);
    expect(send).not.toHaveBeenCalled();
  } finally {
    db.exec("ROLLBACK");
  }
  expect(await preview()).toBeTruthy();
});

it.each([
  "UPDATE UserFlight SET isMyFlight=0", "UPDATE UserFlight SET deleted=1",
  "UPDATE UserFlight SET userId='other'", "UPDATE UserFlight SET accountId=2",
  "UPDATE Flight SET deleted=1", "UPDATE Account SET rawStatus='disabled'",
  "UPDATE Account SET delegatedUserId='other'", "UPDATE Account SET authToken='invalid'",
  "INSERT INTO Account SELECT * FROM Account", "INSERT INTO UserFlight SELECT * FROM UserFlight",
  "UPDATE Ticket SET deleted=1", "UPDATE Ticket SET flightReason='unknown'",
  "UPDATE SyncInfo SET lastSync=1", "INSERT INTO SyncableChanges VALUES(1)",
])("refuses unsafe local state: %s", async sql => {
  db.exec(sql);
  expect((await call(args)).isError).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

it("rejects overrides, non-passenger IDs, malformed seats and unsupported positions", async () => {
  for (const flight_id of [IDS.friendFlight, IDS.followed, IDS.manual, IDS.uncached, "invalid"]) {
    expect((await call({ ...args, flight_id })).isError).toBe(true);
  }
  for (const seat_number of ["", "1", "01A", "12B\n", "A1", "12AB"]) {
    expect((await call({ ...args, seat_number })).isError).toBe(true);
  }
  expect((await call({ ...args, seat_position: "captain" })).isError).toBe(true);
  vi.stubEnv("FLIGHTY_OWNER_USER_ID", IDS.owner);
  expect((await call(args)).isError).toBe(true);
  expect(send).not.toHaveBeenCalled();
});

it("binds confirmation to proposed and current fields and invalidates replaced or expired codes", async () => {
  const old = await preview();
  const current = await preview();
  expect((await call({ ...args, confirm_code: old })).isError).toBe(true);
  expect((await call({ ...args, seat_number: "4A", confirm_code: current })).isError).toBe(true);
  expect((await call({ ...args, confirm_code: current })).isError).toBe(true);
  const code = await preview();
  db.exec("UPDATE Ticket SET pnr='other'");
  expect((await call({ ...args, confirm_code: code })).isError).toBe(true);
  const dir = join(fixture.home, "expire");
  const first = seatConfirmation(IDS.flight, {}, undefined, dir, 0)!;
  expect(seatConfirmation(IDS.flight, {}, first, dir, 300000)).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it("refuses read-only seat calls, other seat-only writes and unexpected sync URLs", async () => {
  const target = readSeatTarget(fixture.mainPath, IDS.flight);
  const ticket = { seatNumber: "1A", pnr: null, seatPosition: null, cabinClass: null, flightReason: null };
  await expect(client("1").setSeat(target, ticket)).rejects.toThrow(/disabled/);
  await expect(client().deleteFlight(IDS.flight)).rejects.toThrow(/disabled/);
  await expect(client().subscribeFlight(IDS.flight)).rejects.toThrow(/disabled/);
  await expect(client().followFlight(IDS.flight)).rejects.toThrow(/disabled/);
  for (const syncUrl of ["https://example.com", endpoint.replace("full", "other"), endpoint.replace("api.", "other.")]) {
    await expect(client("").setSeat({ ...target, syncUrl }, ticket)).rejects.toThrow();
  }
  expect(send).not.toHaveBeenCalled();
});

it("consumes before sending, including on an HTTP failure, without leaking the body", async () => {
  send.mockResolvedValueOnce(new Response("private failure", { status: 400 }));
  const confirm_code = await preview();
  const results = await Promise.all([call({ ...args, confirm_code }), call({ ...args, confirm_code })]);
  expect(results.every(r => r.isError)).toBe(true);
  expect(JSON.stringify(results)).not.toContain("private failure");
  expect(send).toHaveBeenCalledTimes(1);
});
