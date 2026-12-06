import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { utimesSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createErrorFreshness,
  createNotApplicableFreshness,
  parseSyncTimestamp,
  readDatabaseFreshness,
  type FreshnessMetadata,
  type ParsedSyncMarker,
} from "../src/services/freshness.js";
import { sanitizeLastSyncValue } from "../src/replica/schema.js";
import { createFixture } from "./fixture/create.mjs";
import { fixtureTempRoot, trashFixture } from "./fixture/lifecycle.mjs";

// Verified against the real Flighty database on 2026-12-06:
// SyncInfo.lastSync = 1796570679 (INTEGER) === 2026-12-06T15:24:39.000Z.
const REAL_SYNC_SECONDS = 1796570679;
const REAL_SYNC_ISO = "2026-12-06T15:24:39.000Z";
const NOW_ISO = "2026-12-06T15:26:48.000Z";
const NOW_MS = Date.parse(NOW_ISO);

// Shared spec constants (mirrored locally so this black-box test never depends
// on implementation exports).
const UNIX_SECONDS_MIN = 1577836800; // 2020-01-01T00:00:00Z
const UNIX_SECONDS_MAX = 4102444800; // 2100-01-01T00:00:00Z
const FUTURE_SKEW_SECONDS = 300;

type FreshnessBasis = "iso_8601" | "unix_seconds";

// These fields arrive with the implementation under test. Casting keeps the
// assertions readable and lets this file run before the implementation merges.
type FreshnessWithBasis = FreshnessMetadata & {
  last_synced_at_basis: FreshnessBasis | null;
};
type KnownParsedSyncMarker = Extract<ParsedSyncMarker, { kind: "known" }> & {
  basis: FreshnessBasis;
};

describe("numeric SyncInfo.lastSync freshness", () => {
  let fixture: ReturnType<typeof createFixture>;

  beforeEach(() => {
    fixture = createFixture(fixtureTempRoot());
  });

  afterEach(() => {
    trashFixture(fixture.directory);
  });

  function insertSyncRows(
    markers: readonly (number | bigint | string)[]
  ): void {
    const raw = new DatabaseSync(fixture.mainPath);
    try {
      raw.exec("DELETE FROM SyncInfo");
      const stmt = raw.prepare(
        "INSERT INTO SyncInfo (nextURL, lastSync) VALUES (?, ?)"
      );
      for (const marker of markers) {
        stmt.run("https://sync.flightyapp.com/synthetic", marker);
      }
    } finally {
      raw.close();
    }
  }

  function readFreshness(nowMs: number = NOW_MS): FreshnessWithBasis {
    return readDatabaseFreshness({
      dbPath: fixture.mainPath,
      now: nowMs,
    }) as FreshnessWithBasis;
  }

  it("reports the verified real Unix-seconds marker as known with unix_seconds basis", () => {
    insertSyncRows([REAL_SYNC_SECONDS]);

    // Any mtime fallback would falsely report 0 seconds of age.
    const nowDate = new Date(NOW_MS);
    utimesSync(fixture.mainPath, nowDate, nowDate);

    const freshness = readFreshness();

    expect(freshness.queried_at).toBe(NOW_ISO);
    expect(freshness.status).toBe("known");
    expect(freshness.last_synced_at).toBe(REAL_SYNC_ISO);
    expect(freshness.sync_age_seconds).toBe(129);
    expect(freshness.sync_age_minutes).toBe(2.15);
    expect(freshness.last_synced_at_basis).toBe("unix_seconds");
    expect(freshness.source).toBe("SyncInfo.lastSync");
    expect(freshness.unknown_reason_code).toBeNull();
    expect(freshness.unknown_reason).toBeNull();
    expect(freshness.is_future_marker).toBe(false);
    expect(freshness.last_synced_at).not.toBe(freshness.queried_at);
  });

  it.each([
    ["a JS number", REAL_SYNC_SECONDS],
    ["a bigint", BigInt(REAL_SYNC_SECONDS)],
    ["a digit string", String(REAL_SYNC_SECONDS)],
    ["a whitespace-padded digit string", `  ${REAL_SYNC_SECONDS}  `],
  ])("parses the verified Unix-seconds value supplied as %s", (_label, marker) => {
    const parsed = parseSyncTimestamp(marker, NOW_MS) as KnownParsedSyncMarker;

    expect(parsed.kind).toBe("known");
    expect(parsed.lastSyncedAt).toBe(REAL_SYNC_ISO);
    expect(parsed.parsedMs).toBe(REAL_SYNC_SECONDS * 1000);
    expect(parsed.syncAgeSeconds).toBe(129);
    expect(parsed.syncAgeMinutes).toBe(2.15);
    expect(parsed.basis).toBe("unix_seconds");
  });

  it("accepts the inclusive Unix-seconds range boundaries and rejects values just outside them", () => {
    const minParsed = parseSyncTimestamp(
      UNIX_SECONDS_MIN,
      UNIX_SECONDS_MIN * 1000
    ) as KnownParsedSyncMarker;
    expect(minParsed.kind).toBe("known");
    expect(minParsed.lastSyncedAt).toBe("2020-01-01T00:00:00.000Z");
    expect(minParsed.parsedMs).toBe(UNIX_SECONDS_MIN * 1000);
    expect(minParsed.syncAgeSeconds).toBe(0);
    expect(minParsed.syncAgeMinutes).toBe(0);
    expect(minParsed.basis).toBe("unix_seconds");

    expect(parseSyncTimestamp(UNIX_SECONDS_MIN - 1, NOW_MS)).toEqual({
      kind: "unknown",
      reasonCode: "unverified_numeric_sync_format",
      isFutureMarker: false,
    });

    // A clock past 2100 keeps the upper boundary itself out of the future branch.
    const maxParsed = parseSyncTimestamp(
      UNIX_SECONDS_MAX,
      (UNIX_SECONDS_MAX + 1) * 1000
    ) as KnownParsedSyncMarker;
    expect(maxParsed.kind).toBe("known");
    expect(maxParsed.lastSyncedAt).toBe("2100-01-01T00:00:00.000Z");
    expect(maxParsed.parsedMs).toBe(UNIX_SECONDS_MAX * 1000);
    expect(maxParsed.syncAgeSeconds).toBe(1);
    expect(maxParsed.syncAgeMinutes).toBe(0.02);
    expect(maxParsed.basis).toBe("unix_seconds");

    expect(
      parseSyncTimestamp(UNIX_SECONDS_MAX + 1, (UNIX_SECONDS_MAX + 2) * 1000)
    ).toEqual({
      kind: "unknown",
      reasonCode: "unverified_numeric_sync_format",
      isFutureMarker: false,
    });

    // Within-range but ahead of a present-day clock is "future", not "unverified".
    expect(parseSyncTimestamp(UNIX_SECONDS_MAX, NOW_MS)).toEqual({
      kind: "unknown",
      reasonCode: "future_sync_timestamp",
      isFutureMarker: true,
    });
  });

  it.each([
    ["Unix milliseconds", 1796570679000],
    ["Apple Core Data 2001-epoch seconds", 818263479],
    ["a small sequence counter", 42],
    ["fractional Unix seconds", 1796570679.5],
    ["negative Unix seconds", -1796570679],
  ])(
    "keeps %s as unverified_numeric_sync_format with a null basis",
    (_label, marker) => {
      insertSyncRows([marker]);

      const freshness = readFreshness();

      expect(freshness.status).toBe("unknown");
      expect(freshness.last_synced_at).toBeNull();
      expect(freshness.sync_age_seconds).toBeNull();
      expect(freshness.sync_age_minutes).toBeNull();
      expect(freshness.last_synced_at_basis).toBeNull();
      expect(freshness.unknown_reason_code).toBe(
        "unverified_numeric_sync_format"
      );
      expect(freshness.is_future_marker).toBe(false);
      expect(freshness.unknown_reason).toMatch(/2020-01-01/);
      expect(freshness.unknown_reason).toMatch(/2100-01-01/);
      expect(freshness.unknown_reason).toMatch(/integer/i);
      expect(freshness.unknown_reason).toMatch(/unit/i);
      expect(freshness.unknown_reason).not.toContain(String(marker));
      expect(JSON.stringify(freshness)).not.toContain(String(marker));
    }
  );

  it.each([
    ["a leading plus digit string", `+${REAL_SYNC_SECONDS}`],
    ["a leading minus digit string", `-${REAL_SYNC_SECONDS}`],
    ["a decimal digit string", `${REAL_SYNC_SECONDS}.5`],
  ])(
    "keeps %s as a numeric marker rather than parsing it as ISO",
    (_label, marker) => {
      expect(parseSyncTimestamp(marker, NOW_MS)).toEqual({
        kind: "unknown",
        reasonCode: "unverified_numeric_sync_format",
        isFutureMarker: false,
      });
    }
  );

  it("applies the 300-second future skew to numeric markers and clamps age at zero", () => {
    insertSyncRows([REAL_SYNC_SECONDS]);
    const markerMs = REAL_SYNC_SECONDS * 1000;

    const withinSkew = readFreshness(
      markerMs - (FUTURE_SKEW_SECONDS - 1) * 1000
    );
    expect(withinSkew.status).toBe("known");
    expect(withinSkew.last_synced_at).toBe(REAL_SYNC_ISO);
    expect(withinSkew.sync_age_seconds).toBe(0);
    expect(withinSkew.sync_age_minutes).toBe(0);
    expect(withinSkew.last_synced_at_basis).toBe("unix_seconds");
    expect(withinSkew.is_future_marker).toBe(false);

    const atSkew = readFreshness(markerMs - FUTURE_SKEW_SECONDS * 1000);
    expect(atSkew.status).toBe("known");
    expect(atSkew.last_synced_at).toBe(REAL_SYNC_ISO);
    expect(atSkew.sync_age_seconds).toBe(0);
    expect(atSkew.sync_age_minutes).toBe(0);
    expect(atSkew.last_synced_at_basis).toBe("unix_seconds");

    const beyondSkew = readFreshness(
      markerMs - (FUTURE_SKEW_SECONDS + 1) * 1000
    );
    expect(beyondSkew.status).toBe("unknown");
    expect(beyondSkew.last_synced_at).toBeNull();
    expect(beyondSkew.sync_age_seconds).toBeNull();
    expect(beyondSkew.sync_age_minutes).toBeNull();
    expect(beyondSkew.last_synced_at_basis).toBeNull();
    expect(beyondSkew.unknown_reason_code).toBe("future_sync_timestamp");
    expect(beyondSkew.unknown_reason).toMatch(/future/i);
    expect(beyondSkew.is_future_marker).toBe(true);
    expect(beyondSkew.unknown_reason).not.toContain(String(REAL_SYNC_SECONDS));
  });

  it.each([
    [
      "older numeric row inserted first",
      [REAL_SYNC_SECONDS - 600, REAL_SYNC_SECONDS],
    ],
    [
      "newer numeric row inserted first",
      [REAL_SYNC_SECONDS, REAL_SYNC_SECONDS - 600],
    ],
  ])(
    "selects the latest known numeric SyncInfo row (%s) by parsed time",
    (_label, markers) => {
      insertSyncRows(markers);

      const freshness = readFreshness();

      expect(freshness.status).toBe("known");
      expect(freshness.last_synced_at).toBe(REAL_SYNC_ISO);
      expect(freshness.sync_age_seconds).toBe(129);
      expect(freshness.sync_age_minutes).toBe(2.15);
      expect(freshness.last_synced_at_basis).toBe("unix_seconds");
      expect(freshness.unknown_reason_code).toBeNull();
    }
  );

  it.each([
    [
      "ISO row inserted first",
      ["2026-12-06T15:20:00.000Z", REAL_SYNC_SECONDS],
    ],
    [
      "numeric row inserted first",
      [REAL_SYNC_SECONDS, "2026-12-06T15:20:00.000Z"],
    ],
  ])(
    "selects a later numeric row over an ISO row (%s) and reports unix_seconds basis",
    (_label, markers) => {
      insertSyncRows(markers);

      const freshness = readFreshness();

      expect(freshness.status).toBe("known");
      expect(freshness.last_synced_at).toBe(REAL_SYNC_ISO);
      expect(freshness.sync_age_seconds).toBe(129);
      expect(freshness.last_synced_at_basis).toBe("unix_seconds");
    }
  );

  it("selects a later ISO row over a numeric row and reports iso_8601 basis", () => {
    insertSyncRows(["2026-12-06T15:26:00.000Z", REAL_SYNC_SECONDS]);

    const freshness = readFreshness();

    expect(freshness.status).toBe("known");
    expect(freshness.last_synced_at).toBe("2026-12-06T15:26:00.000Z");
    expect(freshness.sync_age_seconds).toBe(48);
    expect(freshness.sync_age_minutes).toBe(0.8);
    expect(freshness.last_synced_at_basis).toBe("iso_8601");
  });

  it("keeps ISO-8601 parsing unchanged and reports iso_8601 basis", () => {
    insertSyncRows(["2026-12-06T10:24:39-05:00"]);

    const freshness = readFreshness();
    expect(freshness.status).toBe("known");
    expect(freshness.last_synced_at).toBe(REAL_SYNC_ISO);
    expect(freshness.sync_age_seconds).toBe(129);
    expect(freshness.last_synced_at_basis).toBe("iso_8601");

    const parsed = parseSyncTimestamp(
      "2026-12-06T10:24:39-05:00",
      NOW_MS
    ) as KnownParsedSyncMarker;
    expect(parsed.kind).toBe("known");
    expect(parsed.lastSyncedAt).toBe(REAL_SYNC_ISO);
    expect(parsed.parsedMs).toBe(REAL_SYNC_SECONDS * 1000);
    expect(parsed.basis).toBe("iso_8601");
  });

  it("sets last_synced_at_basis to null for non-known, not-applicable, and error freshness", () => {
    insertSyncRows(["2026-02-30T12:00:00Z"]);
    const invalidIso = readFreshness();
    expect(invalidIso.status).toBe("unknown");
    expect(invalidIso.unknown_reason_code).toBe(
      "invalid_or_ambiguous_sync_timestamp"
    );
    expect(invalidIso.last_synced_at_basis).toBeNull();

    const missingFile = readDatabaseFreshness({
      dbPath: join(fixture.directory, "missing.db"),
      now: NOW_MS,
    }) as FreshnessWithBasis;
    expect(missingFile.unknown_reason_code).toBe("missing_database");
    expect(missingFile.last_synced_at_basis).toBeNull();

    const notApplicable = createNotApplicableFreshness({
      now: NOW_MS,
    }) as FreshnessWithBasis;
    expect(notApplicable.status).toBe("not_applicable");
    expect(notApplicable.last_synced_at_basis).toBeNull();

    const errorFreshness = createErrorFreshness({
      now: NOW_MS,
    }) as FreshnessWithBasis;
    expect(errorFreshness.status).toBe("unknown");
    expect(errorFreshness.unknown_reason_code).toBe(
      "error_response_sync_not_queried"
    );
    expect(errorFreshness.last_synced_at_basis).toBeNull();
  });

  it("never includes the raw numeric marker in reason text or serialized metadata", () => {
    const distinctiveMarker = 987654321;
    insertSyncRows([distinctiveMarker]);

    const freshness = readFreshness();

    expect(freshness.unknown_reason_code).toBe(
      "unverified_numeric_sync_format"
    );
    expect(freshness.unknown_reason).not.toContain(String(distinctiveMarker));
    expect(JSON.stringify(freshness)).not.toContain(String(distinctiveMarker));
  });

  it("keeps replica sanitization accepting numeric markers exactly as before", () => {
    expect(sanitizeLastSyncValue(REAL_SYNC_SECONDS)).toBe(REAL_SYNC_SECONDS);
    expect(sanitizeLastSyncValue(BigInt(REAL_SYNC_SECONDS))).toBe(
      BigInt(REAL_SYNC_SECONDS)
    );
    expect(sanitizeLastSyncValue(String(REAL_SYNC_SECONDS))).toBe(
      String(REAL_SYNC_SECONDS)
    );
    expect(sanitizeLastSyncValue(1796570679000)).toBe(1796570679000);
    expect(sanitizeLastSyncValue(818263479)).toBe(818263479);
    expect(sanitizeLastSyncValue(null)).toBeNull();
  });
});
