import { describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { parseSearchLegs, selectLeg } from "../src/services/flight-search.js";
import { FlightyApi } from "../src/services/flighty-api.js";
import { loadRuntimePolicy } from "../src/services/policy.js";
import { findFlight, registerWriteTools, type WriteApi, type WriteDatabase } from "../src/tools/write.js";
import { sanitizeReceiptError } from "../src/remote/redaction.js";
import { leg, message, number, text } from "./leg-fixture.js";
import { fixture } from "./remote-fixture.js";

const AIRLINE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OUT = "11111111-1111-4111-8111-111111111111";
const BACK = "22222222-2222-4222-8222-222222222222";

const airport = (iata: string, zone: string) =>
  message(1, text(1, AIRLINE), text(2, iata + " Intl."), text(3, iata), text(5, zone), message(6, Buffer.concat([Buffer.from([9]), Buffer.alloc(8)])));
const legBytes = (id: string, from: [string, string], to: [string, string], seconds: number) =>
  message(1, text(1, id),
    message(2, airport(...from), message(4, message(1, number(1, seconds)))),
    message(3, airport(...to)),
    // A linked inbound aircraft carries its own id and airports and must not be read as a leg.
    message(10, text(1, "33333333-3333-4333-8333-333333333333"), message(2, airport("LAX", "America/Los_Angeles"))));

const ORD: [string, string] = ["ORD", "America/Chicago"];
const SFO: [string, string] = ["SFO", "America/Los_Angeles"];
const outbound = legBytes(OUT, ORD, SFO, 1804692000);
const inbound = legBytes(BACK, SFO, ORD, 1804708260);
// Out-and-back number: the unwanted direction comes first.
const ZZ100 = message(2, outbound, inbound, message(2, text(1, OUT)));

function harness(body: Buffer) {
  const posts: string[] = [];
  const api = new FlightyApi({
    policy: loadRuntimePolicy({}),
    readAuthToken: () => "synthetic-login",
    getBuildToken: () => "synthetic-build",
    readSyncUrl: () => null,
    fetchImpl: vi.fn(async (url: string) => {
      posts.push(String(url));
      return new Response(String(url).endsWith("/v1/search") ? new Uint8Array(body) : null, { status: 200 });
    }) as unknown as typeof fetch,
  });
  const db: WriteDatabase = {
    lookupAirlines: () => [{ id: AIRLINE, name: "Synthetic Airline", iata: "ZZ" }],
    getRemovalFlight: () => null,
  };
  const tools = new Map<string, (params: object) => Promise<{ content: { text: string }[]; isError?: boolean }>>();
  registerWriteTools({ registerTool: (name: string, _: unknown, run: never) => tools.set(name, run) } as unknown as McpServer, db, api as WriteApi);
  return { run: (tool: string, extra = {}) => tools.get(tool)!({ flight_code: "ZZ100", date: "2027-03-10", ...extra }),
    subscribed: () => posts.filter((url) => url.includes("/subscribe")) };
}

describe("search legs", () => {
  it("reads every leg and ignores nested flights", () => {
    expect(parseSearchLegs(ZZ100)).toEqual([
      { serverUuid: OUT, departureAirport: "ORD", arrivalAirport: "SFO", departureTime: "2027-03-10T15:20:00.000Z", departureTimezone: "America/Chicago" },
      { serverUuid: BACK, departureAirport: "SFO", arrivalAirport: "ORD", departureTime: "2027-03-10T19:51:00.000Z", departureTimezone: "America/Los_Angeles" },
    ]);
  });
  it("returns no legs for an empty response and rejects damaged ones", () => {
    expect(parseSearchLegs(Buffer.alloc(0))).toEqual([]);
    expect(() => parseSearchLegs(ZZ100.subarray(0, ZZ100.length - 5))).toThrow(/not recognized/);
    expect(() => parseSearchLegs(Buffer.from("<html>not protobuf</html>"))).toThrow(/not recognized/);
    expect(() => parseSearchLegs(message(2, message(1, text(1, "nope"))))).toThrow(/not recognized/);
  });
  it("refuses a leg whose airports cannot be read, with or without a route", () => {
    const found = parseSearchLegs(message(2, message(1, text(1, OUT)))).map((leg) => ({ leg }));
    expect(() => selectLeg(found, {})).toThrow(/could not be read/);
    expect(() => selectLeg(found, { departureAirport: "SFO" })).toThrow(/No leg matches/);
    expect(() => selectLeg([{ leg: leg(OUT, { arrivalAirport: null }) }], { departureAirport: "AAA" })).toThrow(/could not be read/);
  });
  it("refuses single legs from two airlines sharing a code, and accepts one leg seen twice", async () => {
    const db: WriteDatabase = { getRemovalFlight: () => null, lookupAirlines: () => [
      { id: AIRLINE, name: "First", iata: "ZZ" }, { id: OUT, name: "Second", iata: "ZZ" }] };
    const api = (second: string) => ({ searchFlight: async (id: string) => [leg(id === AIRLINE ? OUT : second)] }) as unknown as WriteApi;
    await expect(findFlight(db, api(BACK), "ZZ", "100", "2027-03-10")).rejects.toThrow(/Several legs match/);
    expect((await findFlight(db, api(OUT), "ZZ", "100", "2027-03-10")).match?.airline.name).toBe("First");
  });
  it("points to the app when the full route is still ambiguous", () => {
    expect(() => selectLeg([{ leg: leg(OUT) }, { leg: leg(BACK) }], { departureAirport: "AAA", arrivalAirport: "BBB" })).toThrow(/Flighty app/);
  });
  it.each([2, 3, 30])("keeps the instruction and whole legs within the receipt limit for %i legs", (count) => {
    const found = Array.from({ length: count }, (_, i) => ({ leg: leg(`${String(i).padStart(8, "0")}-1111-4111-8111-111111111111`) }));
    let message = "";
    try { selectLeg(found, {}); } catch (error) { message = (error as Error).message; }
    expect(message).toContain("Retry with departure_airport and arrival_airport");
    expect(message.length).toBeLessThanOrEqual(300);
    expect(sanitizeReceiptError(message)).toBe(message);
    if (count <= 3) expect(message.match(/AAA-BBB 2027-01-01 12:00/g)).toHaveLength(count);
    else expect(message).toMatch(/; \+\d+ more\.$/);
  });
});

describe.each(["flighty_add_flight", "flighty_follow_flight"])("%s leg choice", (tool) => {
  it("adds nothing when both directions match and lists them", async () => {
    const h = harness(ZZ100);
    const result = await h.run(tool);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/ORD-SFO 2027-03-10 09:20/);
    expect(result.content[0].text).toMatch(/SFO-ORD 2027-03-10 11:51/);
    expect(h.subscribed()).toEqual([]);
  });
  it.each([{ departure_airport: "SFO" }, { arrival_airport: "ord" }, { departure_airport: "SFO", arrival_airport: "ORD" }])(
    "adds the requested leg for %j", async (route) => {
      const h = harness(ZZ100);
      const result = JSON.parse((await h.run(tool, route)).content[0].text);
      expect(result).toMatchObject({ server_flight_uuid: BACK, departure_airport: "SFO", arrival_airport: "ORD", departure_time: "2027-03-10T19:51:00.000Z" });
      expect(h.subscribed()).toHaveLength(1);
      expect(h.subscribed()[0]).toContain(BACK);
    });
  it("adds nothing when no leg matches the route, even if there is only one leg", async () => {
    const h = harness(message(2, outbound));
    const result = await h.run(tool, { departure_airport: "SFO" });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("ORD-SFO");
    expect(h.subscribed()).toEqual([]);
  });
  it("still adds a single leg without a route", async () => {
    const h = harness(message(2, outbound));
    expect(JSON.parse((await h.run(tool)).content[0].text).server_flight_uuid).toBe(OUT);
  });
  it("rejects a bad airport before any request", async () => {
    const h = harness(ZZ100);
    expect((await h.run(tool, { departure_airport: "Oakland" })).content[0].text).toContain("3-letter");
    expect(h.subscribed()).toEqual([]);
  });
});

describe("remote executor leg choice", () => {
  it("fails before dispatch when ambiguous and honours a signed route", async () => {
    const f = fixture();
    try {
      f.api.searchFlight.mockResolvedValue(parseSearchLegs(ZZ100));
      const add = { kind: "add", flight_code: "UA100", date: "2027-03-10" } as const;
      const refused = await f.executor.submit(f.request(add));
      expect(refused.body.state).toBe("failed");
      expect(refused.body.error).toContain("SFO-ORD");
      expect(f.api.subscribeFlight).not.toHaveBeenCalled();
      const added = await f.executor.submit(f.request({ ...add, departure_airport: "SFO" }));
      expect(added.body.state).toBe("succeeded");
      expect(added.body.result).toMatchObject({ server_flight_uuid: BACK, departure_airport: "SFO" });
      expect(f.api.subscribeFlight).toHaveBeenCalledWith(BACK);
    } finally { f.close(); }
  });
});
