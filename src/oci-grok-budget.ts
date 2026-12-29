import { accessSync, closeSync, constants, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const OCI_GROK_LIMIT_MICROUSD = 90_000_000;

export interface OciGrokTokens {
  input: number;
  cached: number;
  output: number;
}

export function initializeOciGrokBudget(path: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  closeSync(openSync(path, "wx", 0o600));
  withBudget(path, (db) => db.exec(`
    CREATE TABLE guard (id INTEGER PRIMARY KEY CHECK(id = 1), frozen INTEGER NOT NULL CHECK(frozen IN (0, 1))) STRICT;
    INSERT INTO guard VALUES (1, 0);
    CREATE TABLE calls (
      id INTEGER PRIMARY KEY,
      time TEXT NOT NULL,
      project TEXT NOT NULL CHECK(project IN ('aetherops', 'pentforge')),
      input_tokens INTEGER CHECK(input_tokens >= 0),
      cached_tokens INTEGER CHECK(cached_tokens >= 0 AND cached_tokens <= input_tokens),
      output_tokens INTEGER CHECK(output_tokens >= 0),
      cost_microusd INTEGER NOT NULL CHECK(cost_microusd >= 0),
      CHECK((input_tokens IS NULL AND cached_tokens IS NULL AND output_tokens IS NULL AND cost_microusd > 0) OR
            (input_tokens IS NOT NULL AND cached_tokens IS NOT NULL AND output_tokens IS NOT NULL))
    ) STRICT;
  `));
}

function writableFile(path: string) {
  const file = lstatSync(path);
  if (!file.isFile() || (file.mode & 0o277) !== 0o200) throw new Error("budget file must be private and writable");
  accessSync(path, constants.R_OK | constants.W_OK);
  accessSync(dirname(path), constants.W_OK);
  return file;
}

function withBudget<T>(path: string, operation: (db: DatabaseSync) => T): T {
  const before = writableFile(path);
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA synchronous=EXTRA; BEGIN IMMEDIATE;");
    const result = operation(db);
    db.exec("COMMIT;");
    const after = writableFile(path);
    if (before.ino !== after.ino || before.dev !== after.dev) throw new Error("budget file was replaced");
    return result;
  } finally {
    db.close();
  }
}

function total(db: DatabaseSync): number {
  const guard = db.prepare("SELECT frozen FROM guard WHERE id = 1").get();
  if (guard?.frozen !== 0) throw new Error("budget is frozen or damaged");
  const cost = db.prepare("SELECT COALESCE(SUM(cost_microusd), 0) AS cost FROM calls").get()?.cost;
  if (typeof cost !== "number" || !Number.isSafeInteger(cost) || cost < 0 || cost > OCI_GROK_LIMIT_MICROUSD) {
    throw new Error("budget total is invalid");
  }
  return cost;
}

export function ociGrokBudgetReady(path: string): boolean {
  return withBudget(path, (db) => {
    if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") throw new Error("budget is damaged");
    return total(db) < OCI_GROK_LIMIT_MICROUSD;
  });
}

export function reserveOciGrokCall(path: string, project: string, cost: number): number | undefined {
  return withBudget(path, (db) => {
    if (total(db) + cost > OCI_GROK_LIMIT_MICROUSD) return undefined;
    const result = db.prepare("INSERT INTO calls (time, project, cost_microusd) VALUES (?, ?, ?)")
      .run(new Date().toISOString(), project, cost);
    return Number(result.lastInsertRowid);
  });
}

export function freezeOciGrokBudget(path: string): void {
  withBudget(path, (db) => db.exec("UPDATE guard SET frozen = 1 WHERE id = 1"));
}

export function settleOciGrokCall(path: string, id: number, tokens: OciGrokTokens, cost: number, outOfBounds: boolean): void {
  withBudget(path, (db) => {
    const result = db.prepare(`UPDATE calls SET input_tokens = ?, cached_tokens = ?, output_tokens = ?, cost_microusd = ?
      WHERE id = ? AND input_tokens IS NULL AND (cost_microusd >= ? OR ? = 1)`)
      .run(tokens.input, tokens.cached, tokens.output, cost, id, cost, Number(outOfBounds));
    if (result.changes !== 1) throw new Error("budget reservation is missing or inconsistent");
    // A provider that exceeds its documented bounds invalidates all future reservations.
    if (outOfBounds) db.prepare("UPDATE guard SET frozen = 1 WHERE id = 1").run();
  });
}
