import { chmodSync, copyFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { expect, it } from "vitest";

import {
  initializeOciGrokBudget,
  OciGrokPauseError,
  pauseOciGrokGuard,
  pauseSettingPath,
  readOciGrokPause,
  recordOciGrokBilled,
  reserveOciGrokCall,
  resumeOciGrokGuard,
} from "../src/oci-grok-budget.js";
import { useSandbox } from "./helpers.js";

const sandbox = useSandbox("oci-grok-pause-verify");

const VERIFY_SEED = "oci-grok-pause-v1";

function makePrng(seedText: string): () => number {
  let state = 0x811c9dc5;
  for (let i = 0; i < seedText.length; i++) {
    state ^= seedText.charCodeAt(i);
    state = Math.imul(state, 0x01000193) >>> 0;
  }
  if (state === 0) state = 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

function pick<T>(next: () => number, items: readonly T[]): T {
  return items[Math.floor(next() * items.length)]!;
}

function randomJsonWs(next: () => number): string {
  const chars = [" ", "\t", "\r", "\n"];
  const count = Math.floor(next() * 4);
  let out = "";
  for (let i = 0; i < count; i++) out += pick(next, chars);
  return out;
}

/**
 * Independent oracle derived strictly from RFC 8259 and the single-setting rule:
 * only a UTF-8 file <= 1024 bytes representing a JSON object with a single
 * boolean "paused" key and no duplicate keys is valid.
 */
function oraclePausePayload(raw: Buffer): "active" | "paused" | "malformed" {
  if (raw.byteLength > 1024) return "malformed";
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
  } catch {
    return "malformed";
  }
  // Reject non-RFC-8259 whitespace (BOM, vertical tab, form feed, NBSP, etc.).
  const trimmed = text.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return "malformed";
  const inner = trimmed.slice(1, -1).replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, "");
  const colon = inner.indexOf(":");
  if (colon < 0) return "malformed";
  const key = inner.slice(0, colon).replace(/[ \t\r\n]+$/g, "");
  const value = inner.slice(colon + 1).replace(/^[ \t\r\n]+/g, "");
  if (key !== '"paused"') return "malformed";
  if (value === "false") return "active";
  if (value === "true") return "paused";
  return "malformed";
}

function generateCase(next: () => number, index: number): Buffer {
  const kind = index % 12;
  switch (kind) {
    case 0:
      return Buffer.from(`${randomJsonWs(next)}{${randomJsonWs(next)}"paused"${randomJsonWs(next)}:${randomJsonWs(next)}false${randomJsonWs(next)}}${randomJsonWs(next)}`);
    case 1:
      return Buffer.from(`${randomJsonWs(next)}{${randomJsonWs(next)}"paused"${randomJsonWs(next)}:${randomJsonWs(next)}true${randomJsonWs(next)}}${randomJsonWs(next)}`);
    case 2: {
      // Duplicate key smuggling attempts.
      const a = next() < 0.5 ? "true" : "false";
      const b = next() < 0.5 ? "true" : "false";
      return Buffer.from(`{"paused":${a},"paused":${b}}\n`);
    }
    case 3: {
      // Extra keys alongside paused.
      const extraKey = pick(next, ["extra", "__proto__", "reason", "enabled", "override", ""]);
      const val = next() < 0.5 ? "false" : "true";
      return Buffer.from(`{"paused":${val},${JSON.stringify(extraKey)}:${JSON.stringify(pick(next, [true, false, null, 0, "x"]))}}\n`);
    }
    case 4: {
      // Wrong value types for "paused".
      const badValue = pick(next, ['"false"', '"true"', "0", "1", "null", "[]", "{}", "False", "TRUE", "undefined", "-0"]);
      return Buffer.from(`{"paused":${badValue}}\n`);
    }
    case 5: {
      // Wrong key names, casing, or unicode escapes.
      const badKey = pick(next, ['"PAUSED"', '"Paused"', '"enabled"', '"\\u0070aused"', '"paused "', '""', "paused"]);
      return Buffer.from(`{${badKey}:false}\n`);
    }
    case 6: {
      // Non-RFC-8259 whitespace or BOM or NUL prefix/suffix.
      const badWs = pick(next, ["\ufeff", "\v", "\f", "\u00a0", "\u200b", "\0"]);
      const pos = Math.floor(next() * 3);
      if (pos === 0) return Buffer.from(`${badWs}{"paused":false}\n`);
      if (pos === 1) return Buffer.from(`{${badWs}"paused":false}\n`);
      return Buffer.from(`{"paused":false}${badWs}`);
    }
    case 7: {
      // Truncated or trailing garbage.
      const base = '{"paused":false}';
      if (next() < 0.5) return Buffer.from(base.slice(0, Math.floor(next() * base.length)));
      return Buffer.from(`${base}${pick(next, ["}", ",", " // ok", "/*ok*/", "false", "x"])}`);
    }
    case 8: {
      // Non-object JSON or empty.
      return Buffer.from(pick(next, ["", "   \n", "false", "true", "null", "0", '["paused",false]', "{}"]));
    }
    case 9: {
      // Invalid UTF-8 byte sequences.
      const len = 1 + Math.floor(next() * 32);
      const buf = Buffer.alloc(len);
      for (let i = 0; i < len; i++) buf[i] = Math.floor(next() * 256);
      buf[Math.floor(next() * len)] = pick(next, [0x80, 0xc0, 0xc1, 0xf5, 0xfe, 0xff]);
      return buf;
    }
    case 10: {
      // Oversized payloads (> 1024 bytes) wrapping valid JSON.
      const pad = 1025 + Math.floor(next() * 512);
      return Buffer.from(`${" ".repeat(pad)}{"paused":false}`);
    }
    default: {
      // Random ASCII strings.
      const alphabet = 'abcdefghijklmnopqrstuvwxyz":{},[]0123456789 \t\r\n\\/';
      const len = Math.floor(next() * 48);
      let s = "";
      for (let i = 0; i < len; i++) s += alphabet[Math.floor(next() * alphabet.length)];
      return Buffer.from(s);
    }
  }
}

it("Rule 1 (property): fail-closed parsing over generated pause payloads matches the strict single-setting oracle", () => {
  const cases = Number(process.env.OCI_GROK_VERIFY_CASES ?? "500");
  const next = makePrng(VERIFY_SEED);
  const budgetPath = join(sandbox.dir(), "state", "oci-grok-budget.sqlite");
  initializeOciGrokBudget(budgetPath);
  const pausePath = pauseSettingPath(budgetPath);
  const ledgerFiles = [budgetPath, `${budgetPath}.continuity`];
  const ledgerBefore = ledgerFiles.map((path) => readFileSync(path));

  let activeCount = 0;
  let pausedCount = 0;
  let malformedCount = 0;

  for (let i = 0; i < cases; i++) {
    const payload = generateCase(next, i);
    const expected = oraclePausePayload(payload);
    writeFileSync(pausePath, payload);
    chmodSync(pausePath, 0o600);

    const observed = readOciGrokPause(budgetPath);
    if (expected === "active") {
      activeCount++;
      expect(observed, `case ${i}`).toEqual({ state: "active", paused: false, allowed: true });
    } else if (expected === "paused") {
      pausedCount++;
      expect(observed, `case ${i}`).toMatchObject({
        state: "paused",
        allowed: false,
        code: "oci_grok_paused",
      });
      expect(() => reserveOciGrokCall(budgetPath, "aetherops", 100)).toThrow(OciGrokPauseError);
    } else {
      malformedCount++;
      expect(observed, `case ${i}`).toMatchObject({
        state: "malformed",
        allowed: false,
        code: "oci_grok_pause_setting_malformed",
      });
      expect(() => reserveOciGrokCall(budgetPath, "aetherops", 100)).toThrow(OciGrokPauseError);
    }
  }

  expect(activeCount).toBeGreaterThan(0);
  expect(pausedCount).toBeGreaterThan(0);
  expect(malformedCount).toBeGreaterThan(0);
  expect(ledgerFiles.map((path) => readFileSync(path))).toEqual(ledgerBefore);
});

it("Rule 1 (bounded): across all 512 POSIX permission modes plus symlink/directory/missing, only private 0400/0600 regular files can admit", () => {
  const budgetPath = join(sandbox.dir(), "state", "oci-grok-budget.sqlite");
  initializeOciGrokBudget(budgetPath);
  const pausePath = pauseSettingPath(budgetPath);
  writeFileSync(pausePath, '{"paused":false}\n', { mode: 0o600 });

  const ledgerFiles = [budgetPath, `${budgetPath}.continuity`];
  const ledgerBefore = ledgerFiles.map((path) => readFileSync(path));

  try {
    for (let mode = 0; mode <= 0o777; mode++) {
      chmodSync(pausePath, mode);
      const observed = readOciGrokPause(budgetPath);
      const expectedAllowed = mode === 0o400 || mode === 0o600;
      if (expectedAllowed) {
        expect(observed, `mode 0${mode.toString(8)}`).toEqual({ state: "active", paused: false, allowed: true });
      } else {
        expect(observed, `mode 0${mode.toString(8)}`).toMatchObject({
          state: "unreadable",
          allowed: false,
          code: "oci_grok_pause_setting_unreadable",
        });
        expect(() => reserveOciGrokCall(budgetPath, "aetherops", 100)).toThrow(OciGrokPauseError);
      }
    }
  } finally {
    chmodSync(pausePath, 0o600);
  }

  // Symlink, directory, and missing file all refuse fail-closed with distinct causes.
  const target = join(sandbox.dir(), "target.json");
  writeFileSync(target, '{"paused":false}\n', { mode: 0o600 });
  unlinkSync(pausePath);
  expect(readOciGrokPause(budgetPath)).toMatchObject({
    state: "missing",
    allowed: false,
    code: "oci_grok_pause_setting_missing",
  });
  symlinkSync(target, pausePath);
  expect(readOciGrokPause(budgetPath)).toMatchObject({
    state: "unreadable",
    allowed: false,
    code: "oci_grok_pause_setting_unreadable",
  });
  unlinkSync(pausePath);
  mkdirSync(pausePath, { mode: 0o700 });
  expect(readOciGrokPause(budgetPath)).toMatchObject({
    state: "unreadable",
    allowed: false,
    code: "oci_grok_pause_setting_unreadable",
  });
  rmSync(pausePath, { recursive: true, force: true });

  expect(ledgerFiles.map((path) => readFileSync(path))).toEqual(ledgerBefore);
});

type Action = "pause" | "resume" | "recordBilled" | "delete" | "corrupt" | "unreadable";
type OracleState = "paused" | "active" | "missing" | "malformed" | "unreadable";

const ACTIONS: readonly Action[] = ["pause", "resume", "recordBilled", "delete", "corrupt", "unreadable"];

function oracleStep(state: OracleState, action: Action): OracleState {
  switch (action) {
    case "pause":
      return "paused";
    case "resume":
      return "active";
    case "recordBilled":
      return state;
    case "delete":
      return "missing";
    case "corrupt":
      return "malformed";
    case "unreadable":
      return "unreadable";
  }
}

function billedAdjustment(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare("SELECT billed_adjustment_microusd AS billed, (SELECT COUNT(*) FROM calls) AS calls FROM main.guard WHERE id = 1").get();
    expect(row?.calls).toBe(0);
    return Number(row?.billed);
  } finally {
    db.close();
  }
}

it("Rule 2 (bounded): across every sequence up to 3 operations, only explicit resume lifts refusal and pause never records billed spend", () => {
  const root = sandbox.dir();
  const templateBudget = join(root, "template", "oci-grok-budget.sqlite");
  initializeOciGrokBudget(templateBudget);
  const templateContinuity = `${templateBudget}.continuity`;
  const templatePause = pauseSettingPath(templateBudget);

  const sequences: Action[][] = [];
  for (const a of ACTIONS) {
    sequences.push([a]);
    for (const b of ACTIONS) {
      sequences.push([a, b]);
      for (const c of ACTIONS) {
        sequences.push([a, b, c]);
      }
    }
  }
  expect(sequences).toHaveLength(6 + 36 + 216);

  const workDir = join(root, "work");
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const budgetPath = join(workDir, "oci-grok-budget.sqlite");
  const continuityPath = `${budgetPath}.continuity`;
  const pausePath = pauseSettingPath(budgetPath);

  for (const seq of sequences) {
    // Reset to a clean freshly initialized guard (paused = true, billed = 0).
    try {
      chmodSync(pausePath, 0o600);
    } catch {
      // absent on previous run
    }
    copyFileSync(templateBudget, budgetPath);
    copyFileSync(templateContinuity, continuityPath);
    copyFileSync(templatePause, pausePath);
    chmodSync(budgetPath, 0o600);
    chmodSync(continuityPath, 0o600);
    chmodSync(pausePath, 0o600);

    let expectedState: OracleState = "paused";
    let expectedBilled = 0;

    expect(readOciGrokPause(budgetPath).state).toBe("paused");
    expect(() => reserveOciGrokCall(budgetPath, "aetherops", 100)).toThrow(OciGrokPauseError);

    for (const action of seq) {
      const wasAllowed = readOciGrokPause(budgetPath).allowed;
      const ledgerBefore = [readFileSync(budgetPath), readFileSync(continuityPath)];

      switch (action) {
        case "pause":
          pauseOciGrokGuard(budgetPath);
          break;
        case "resume":
          resumeOciGrokGuard(budgetPath);
          break;
        case "recordBilled":
          expectedBilled += 500_000;
          recordOciGrokBilled(budgetPath, expectedBilled);
          break;
        case "delete":
          try {
            unlinkSync(pausePath);
          } catch {
            // already deleted
          }
          break;
        case "corrupt":
          try {
            chmodSync(pausePath, 0o600);
          } catch {
            // file may not exist yet
          }
          writeFileSync(pausePath, '{"paused":"not-a-bool"}\n', { mode: 0o600 });
          chmodSync(pausePath, 0o600);
          break;
        case "unreadable":
          try {
            chmodSync(pausePath, 0o600);
          } catch {
            writeFileSync(pausePath, '{"paused":false}\n', { mode: 0o600 });
          }
          chmodSync(pausePath, 0o000);
          break;
      }

      expectedState = oracleStep(expectedState, action);
      const observed = readOciGrokPause(budgetPath);
      expect(observed.state, `sequence ${seq.join(" -> ")}`).toBe(expectedState);

      // Only explicit resume can transition allowed from false -> true.
      if (!wasAllowed && observed.allowed) {
        expect(action, `only resume may lift refusal (${seq.join(" -> ")})`).toBe("resume");
      }

      // Nothing other than recordBilled may change ledger files or billed spend.
      if (action !== "recordBilled") {
        expect([readFileSync(budgetPath), readFileSync(continuityPath)]).toEqual(ledgerBefore);
      } else {
        expect(billedAdjustment(budgetPath)).toBe(expectedBilled);
      }

      // Whenever not active, reserveOciGrokCall must refuse with the exact pause cause and leave ledger untouched.
      if (!observed.allowed) {
        const beforeRefusedCall = [readFileSync(budgetPath), readFileSync(continuityPath)];
        let thrown: unknown;
        try {
          reserveOciGrokCall(budgetPath, "aetherops", 100);
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(OciGrokPauseError);
        expect((thrown as OciGrokPauseError).pause.code).toBe(observed.code);
        expect([readFileSync(budgetPath), readFileSync(continuityPath)]).toEqual(beforeRefusedCall);
      }
    }
    expect(billedAdjustment(budgetPath)).toBe(expectedBilled);
  }
}, 120_000);
