import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { basename, dirname, join } from "node:path";

const MAX_PAUSE_FILE_BYTES = 1024;
const CANONICAL_PAUSE_JSON =
  /^[ \t\r\n]*\{[ \t\r\n]*"paused"[ \t\r\n]*:[ \t\r\n]*(true|false)[ \t\r\n]*\}[ \t\r\n]*$/;

export type OciGrokPauseRefusalCode =
  | "oci_grok_paused"
  | "oci_grok_pause_setting_missing"
  | "oci_grok_pause_setting_unreadable"
  | "oci_grok_pause_setting_malformed";

export interface OciGrokPauseRefusal {
  readonly state: "paused" | "missing" | "unreadable" | "malformed";
  readonly paused: boolean | null;
  readonly allowed: false;
  readonly code: OciGrokPauseRefusalCode;
  readonly message: string;
}

export interface OciGrokPauseActive {
  readonly state: "active";
  readonly paused: false;
  readonly allowed: true;
}

export type OciGrokPauseState = OciGrokPauseActive | OciGrokPauseRefusal;

export class OciGrokPauseError extends Error {
  readonly pause: OciGrokPauseRefusal;

  constructor(pause: OciGrokPauseRefusal) {
    super(pause.message);
    this.name = "OciGrokPauseError";
    this.pause = pause;
  }
}

export class OciGrokPauseWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OciGrokPauseWriteError";
  }
}

export class OciGrokLedgerUninitializedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OciGrokLedgerUninitializedError";
  }
}

export function pauseSettingPath(budgetPath: string): string {
  return `${budgetPath}.pause.json`;
}

function pausedRefusal(): OciGrokPauseRefusal {
  return {
    state: "paused",
    paused: true,
    allowed: false,
    code: "oci_grok_paused",
    message: "OCI Grok spending guard is paused; run `llm-router-axi oci-grok resume` to lift the pause",
  };
}

function missingRefusal(): OciGrokPauseRefusal {
  return {
    state: "missing",
    paused: null,
    allowed: false,
    code: "oci_grok_pause_setting_missing",
    message:
      "OCI Grok pause setting is missing; refusing calls fail-closed until set with `llm-router-axi oci-grok pause` or `resume`",
  };
}

function unreadableRefusal(): OciGrokPauseRefusal {
  return {
    state: "unreadable",
    paused: null,
    allowed: false,
    code: "oci_grok_pause_setting_unreadable",
    message: "OCI Grok pause setting is unreadable; refusing calls fail-closed",
  };
}

function malformedRefusal(): OciGrokPauseRefusal {
  return {
    state: "malformed",
    paused: null,
    allowed: false,
    code: "oci_grok_pause_setting_malformed",
    message: "OCI Grok pause setting is malformed; refusing calls fail-closed",
  };
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null | undefined)?.code;
}

function isMissingErrno(code: string | undefined): boolean {
  return code === "ENOENT" || code === "ENOTDIR";
}

function lstatOptional(filePath: string): Stats | null {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if (isMissingErrno(errnoCode(error))) return null;
    throw error;
  }
}

export function assertWritablePauseTarget(filePath: string): void {
  let st: Stats | null;
  try {
    st = lstatOptional(filePath);
  } catch {
    throw new OciGrokPauseWriteError("OCI Grok pause setting target cannot be inspected");
  }
  if (st === null) return;
  if (st.isSymbolicLink()) {
    throw new OciGrokPauseWriteError("OCI Grok pause setting must not be a symlink");
  }
  if (!st.isFile()) {
    throw new OciGrokPauseWriteError("OCI Grok pause setting target is not a regular file");
  }
}

export function readOciGrokPause(budgetPath: string): OciGrokPauseState {
  const filePath = pauseSettingPath(budgetPath);
  let preStat: Stats;
  try {
    preStat = lstatSync(filePath);
  } catch (error) {
    return isMissingErrno(errnoCode(error)) ? missingRefusal() : unreadableRefusal();
  }
  if (preStat.isSymbolicLink() || !preStat.isFile()) return unreadableRefusal();

  let fd = -1;
  try {
    fd = openSync(
      filePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const fdStat = fstatSync(fd);
    // Require a private owner-readable regular file (0o400 or 0o600 only).
    if (!fdStat.isFile() || (fdStat.mode & 0o7577) !== 0o400) return unreadableRefusal();
    if (fdStat.size > MAX_PAUSE_FILE_BYTES) return malformedRefusal();

    const buffer = Buffer.allocUnsafe(MAX_PAUSE_FILE_BYTES + 1);
    let total = 0;
    while (total <= MAX_PAUSE_FILE_BYTES) {
      const bytesRead = readSync(fd, buffer, total, buffer.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > MAX_PAUSE_FILE_BYTES) return malformedRefusal();

    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, total));
    } catch {
      return malformedRefusal();
    }
    const match = CANONICAL_PAUSE_JSON.exec(text);
    if (!match) return malformedRefusal();
    return match[1] === "false"
      ? { state: "active", paused: false, allowed: true }
      : pausedRefusal();
  } catch (error) {
    return isMissingErrno(errnoCode(error)) ? missingRefusal() : unreadableRefusal();
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // best-effort close
      }
    }
  }
}

function writeOciGrokPause(budgetPath: string, paused: boolean): void {
  const filePath = pauseSettingPath(budgetPath);
  assertWritablePauseTarget(filePath);
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(
    dir,
    `.${basename(filePath)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  let fd = -1;
  try {
    fd = openSync(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeFileSync(fd, `${JSON.stringify({ paused })}\n`, "utf8");
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;

    assertWritablePauseTarget(filePath);
    renameSync(tmpPath, filePath);
    const dirFd = openSync(dir, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch (error) {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // best-effort close
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // temp file may not have been created
    }
    if (error instanceof OciGrokPauseWriteError) throw error;
    throw new OciGrokPauseWriteError("could not write OCI Grok pause setting");
  }
}

function assertLedgerInitialized(budgetPath: string): void {
  for (const filePath of [budgetPath, `${budgetPath}.continuity`]) {
    let st: Stats;
    try {
      st = lstatSync(filePath);
    } catch {
      throw new OciGrokLedgerUninitializedError("OCI Grok ledger is not initialized");
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new OciGrokLedgerUninitializedError("OCI Grok ledger is not initialized");
    }
  }
}

export function pauseOciGrokGuard(budgetPath: string): OciGrokPauseRefusal {
  writeOciGrokPause(budgetPath, true);
  return pausedRefusal();
}

export function resumeOciGrokGuard(budgetPath: string): OciGrokPauseActive {
  assertLedgerInitialized(budgetPath);
  writeOciGrokPause(budgetPath, false);
  return { state: "active", paused: false, allowed: true };
}
