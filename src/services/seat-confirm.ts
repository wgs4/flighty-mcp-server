import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { REMOVAL_TTL_MS, previewHash, type RemovalPreview } from "./removal-confirm.js";

// The HTTP gateway starts a separate stdio process for each call. Keep only
// hashes in a private local cache and consume atomically before any network I/O.
export function seatConfirmation(
  flightId: string, preview: RemovalPreview, code?: string,
  directory = join(homedir(), "Library", "Caches", "flighty-mcp-seat"),
  now = Date.now()
): string | null {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
    throw new Error("Unsafe confirmation directory.");
  }
  const db = new DatabaseSync(join(directory, "pending.sqlite"));
  try {
    db.exec(`PRAGMA busy_timeout=1000;
      CREATE TABLE IF NOT EXISTS pending (flight TEXT PRIMARY KEY, fingerprint TEXT, digest TEXT, expires INTEGER);
      BEGIN IMMEDIATE`);
    db.prepare("DELETE FROM pending WHERE expires <= ?").run(now);
    const digest = (value: string) => createHash("sha256").update(value).digest("hex");
    const key = digest(flightId.toLowerCase());
    const fingerprint = previewHash(preview);
    let result: string | null;
    if (code === undefined) {
      result = randomBytes(16).toString("hex");
      db.prepare("INSERT OR REPLACE INTO pending VALUES (?, ?, ?, ?)")
        .run(key, fingerprint, digest(result), now + REMOVAL_TTL_MS);
    } else {
      const row = db.prepare("DELETE FROM pending WHERE flight = ? AND digest = ? RETURNING fingerprint")
        .get(key, digest(code));
      result = row?.fingerprint === fingerprint ? code : null;
    }
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}
