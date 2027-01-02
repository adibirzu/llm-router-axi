import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, lstatSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  assertWritablePauseTarget,
  OciGrokPauseError,
  pauseOciGrokGuard,
  pauseSettingPath,
  readOciGrokPause,
} from "./oci-grok-pause.js";

export {
  OciGrokLedgerUninitializedError,
  OciGrokPauseError,
  OciGrokPauseWriteError,
  pauseOciGrokGuard,
  pauseSettingPath,
  readOciGrokPause,
  resumeOciGrokGuard,
  type OciGrokPauseActive,
  type OciGrokPauseRefusal,
  type OciGrokPauseRefusalCode,
  type OciGrokPauseState,
} from "./oci-grok-pause.js";

export const OCI_GROK_LIMIT_MICROUSD = 90_000_000;

export interface OciGrokTokens {
  input: number;
  cached: number;
  output: number;
}

function continuityPath(path: string): string {
  return `${path}.continuity`;
}

export function initializeOciGrokBudget(path: string): void {
  assertWritablePauseTarget(pauseSettingPath(path));
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // The continuity file's exclusive create prevents a lost count from becoming a fresh budget.
  closeSync(openSync(continuityPath(path), "wx", 0o600));
  closeSync(openSync(path, "wx", 0o600));
  withBudget(path, (db) => {
    db.exec(`
      CREATE TABLE main.guard (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        identity TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision >= 0),
        frozen INTEGER NOT NULL CHECK(frozen IN (0, 1)),
        billed_adjustment_microusd INTEGER NOT NULL CHECK(billed_adjustment_microusd >= 0)
      ) STRICT;
      CREATE TABLE continuity.guard (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        identity TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK(revision >= 0)
      ) STRICT;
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
    `);
    const identity = randomUUID();
    db.prepare("INSERT INTO main.guard VALUES (1, ?, 0, 0, 0)").run(identity);
    db.prepare("INSERT INTO continuity.guard VALUES (1, ?, 0)").run(identity);
  }, true);
  pauseOciGrokGuard(path);
}

function writableFile(path: string) {
  const file = lstatSync(path);
  if (!file.isFile() || (file.mode & 0o277) !== 0o200) throw new Error("budget file must be private and writable");
  accessSync(path, constants.R_OK | constants.W_OK);
  accessSync(dirname(path), constants.W_OK);
  return file;
}

function withBudget<T>(path: string, operation: (db: DatabaseSync) => T, initializing = false): T {
  const files = [path, continuityPath(path)];
  const before = files.map(writableFile);
  const db = new DatabaseSync(path);
  try {
    db.prepare("ATTACH DATABASE ? AS continuity").run(files[1]);
    // SQLite can commit two attached files atomically only with rollback journaling, not WAL.
    for (const schema of ["main", "continuity"] as const) {
      if (db.prepare(`PRAGMA ${schema}.journal_mode`).get()?.journal_mode !== "delete") {
        throw new Error("budget requires rollback journaling");
      }
      db.exec(`PRAGMA ${schema}.synchronous=EXTRA`);
    }
    db.exec("BEGIN IMMEDIATE");
    if (!initializing && !db.prepare(`SELECT 1 FROM main.guard AS budget
      JOIN continuity.guard USING (id, identity, revision) WHERE budget.id = 1`).get()) {
      throw new Error("budget does not match its continuity record");
    }
    const result = operation(db);
    db.exec("COMMIT;");
    for (const [index, path] of files.entries()) {
      const after = writableFile(path);
      if (before[index].ino !== after.ino || before[index].dev !== after.dev) throw new Error("budget file was replaced");
    }
    return result;
  } finally {
    db.close();
  }
}

function advanceBudget(db: DatabaseSync): void {
  db.exec(`UPDATE main.guard SET revision = revision + 1 WHERE id = 1;
    UPDATE continuity.guard SET revision = revision + 1 WHERE id = 1;`);
}

function total(db: DatabaseSync): number {
  const guard = db.prepare("SELECT frozen, billed_adjustment_microusd FROM main.guard WHERE id = 1").get();
  const adjustment = guard?.billed_adjustment_microusd;
  if (guard?.frozen !== 0 || typeof adjustment !== "number" || !Number.isSafeInteger(adjustment) || adjustment < 0) {
    throw new Error("budget is frozen or damaged");
  }
  const cost = db.prepare("SELECT COALESCE(SUM(cost_microusd), 0) + ? AS cost FROM calls").get(adjustment)?.cost;
  if (typeof cost !== "number" || !Number.isSafeInteger(cost) || cost < 0 || cost > OCI_GROK_LIMIT_MICROUSD) {
    throw new Error("budget total is invalid");
  }
  return cost;
}

export function recordOciGrokBilled(path: string, billed: number): void {
  if (!Number.isSafeInteger(billed) || billed < 0) throw new Error("invalid billed amount");
  withBudget(path, (db) => {
    const row = db.prepare(`SELECT billed_adjustment_microusd AS adjustment,
      (SELECT COALESCE(SUM(cost_microusd), 0) FROM calls WHERE input_tokens IS NOT NULL) AS settled
      FROM main.guard WHERE id = 1`).get();
    const adjustment = row?.adjustment;
    const settled = row?.settled;
    if (typeof adjustment !== "number" || !Number.isSafeInteger(adjustment) || adjustment < 0 ||
        typeof settled !== "number" || !Number.isSafeInteger(settled) || settled < 0) throw new Error("invalid budget total");
    // Billed spend replaces only the settled subtotal; unresolved reservations still count.
    const required = billed - settled;
    if (required <= adjustment) return;
    db.prepare("UPDATE main.guard SET billed_adjustment_microusd = ? WHERE id = 1").run(required);
    advanceBudget(db);
  });
}

export function ociGrokBudgetReady(path: string): boolean {
  return withBudget(path, (db) => {
    if (db.prepare("PRAGMA main.quick_check").get()?.quick_check !== "ok" ||
        db.prepare("PRAGMA continuity.quick_check").get()?.quick_check !== "ok") throw new Error("budget is damaged");
    return total(db) < OCI_GROK_LIMIT_MICROUSD;
  });
}

export function ociGrokBudgetStatusReady(path: string): boolean {
  const databases: DatabaseSync[] = [];
  try {
    const files = [path, continuityPath(path)];
    for (const file of files) {
      const stat = lstatSync(file);
      if (!stat.isFile() || (stat.mode & 0o277) !== 0o200) return false;
      for (const suffix of ["-journal", "-wal", "-shm"]) {
        try {
          lstatSync(`${file}${suffix}`);
          return false;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
    }
    for (const file of files) {
      const db = new DatabaseSync(file, { readOnly: true });
      databases.push(db);
      db.exec("BEGIN");
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete" ||
          db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok") return false;
    }
    const [budget, continuity] = databases;
    const guard = budget.prepare("SELECT id, identity, revision FROM guard WHERE id = 1").get();
    const witness = continuity.prepare("SELECT id, identity, revision FROM guard WHERE id = 1").get();
    if (!guard || !witness || guard.id !== witness.id || guard.identity !== witness.identity ||
        guard.revision !== witness.revision) return false;
    return total(budget) < OCI_GROK_LIMIT_MICROUSD;
  } catch {
    return false;
  } finally {
    for (const db of databases.reverse()) db.close();
  }
}

export function reserveOciGrokCall(path: string, project: string, cost: number): number | undefined {
  const pause = readOciGrokPause(path);
  if (!pause.allowed) throw new OciGrokPauseError(pause);
  return withBudget(path, (db) => {
    const pause = readOciGrokPause(path);
    if (!pause.allowed) throw new OciGrokPauseError(pause);
    if (total(db) + cost > OCI_GROK_LIMIT_MICROUSD) return undefined;
    const result = db.prepare("INSERT INTO calls (time, project, cost_microusd) VALUES (?, ?, ?)")
      .run(new Date().toISOString(), project, cost);
    advanceBudget(db);
    return Number(result.lastInsertRowid);
  });
}

export function freezeOciGrokBudget(path: string): void {
  withBudget(path, (db) => {
    db.exec("UPDATE main.guard SET frozen = 1 WHERE id = 1");
    advanceBudget(db);
  });
}

export function settleOciGrokCall(path: string, id: number, tokens: OciGrokTokens, cost: number, outOfBounds: boolean): void {
  withBudget(path, (db) => {
    const result = db.prepare(`UPDATE calls SET input_tokens = ?, cached_tokens = ?, output_tokens = ?, cost_microusd = ?
      WHERE id = ? AND input_tokens IS NULL AND (cost_microusd >= ? OR ? = 1)`)
      .run(tokens.input, tokens.cached, tokens.output, cost, id, cost, Number(outOfBounds));
    if (result.changes !== 1) throw new Error("budget reservation is missing or inconsistent");
    // A provider that exceeds its documented bounds invalidates all future reservations.
    if (outOfBounds) db.prepare("UPDATE main.guard SET frozen = 1 WHERE id = 1").run();
    advanceBudget(db);
  });
}
