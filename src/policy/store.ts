import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { readDefaultPolicy } from "./default.js";
import type { Policy } from "./types.js";
import { validatePolicy, type PolicyIssue } from "./validate.js";

export type Env = Record<string, string | undefined>;

export class PolicyWriteTargetError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyWriteTargetError";
  }
}

export function configDir(env: Env = process.env): string {
  const base =
    env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.length > 0
      ? env.XDG_CONFIG_HOME
      : join(homedir(), ".config");
  return join(base, "llm-router-axi");
}

export function configPath(env: Env = process.env): string {
  return join(configDir(env), "policy.json");
}

export function stateDir(env: Env = process.env): string {
  const base =
    env.XDG_STATE_HOME && env.XDG_STATE_HOME.length > 0
      ? env.XDG_STATE_HOME
      : join(homedir(), ".local", "state");
  return join(base, "llm-router-axi");
}

export interface WritePolicyOptions {
  expectedPreviousContent?: string | null;
}

export type PolicyRead =
  | {
      ok: true;
      policy: Policy;
      source: "file" | "default";
      path: string;
      exists: boolean;
      rawContent?: string;
    }
  | {
      ok: false;
      path: string;
      message: string;
      issues: PolicyIssue[];
    };

export function readPolicyFile(
  path: string,
  options?: { noFollow?: boolean; deferLocalPrefixCheck?: boolean },
): PolicyRead {
  let raw: string;
  if (options?.noFollow) {
    let st: Stats;
    try {
      st = lstatSync(path);
    } catch {
      return { ok: false, path, message: `policy file unreadable: ${path}`, issues: [] };
    }
    if (st.isSymbolicLink()) {
      return {
        ok: false,
        path,
        message: `policy file must not be a symlink: ${path}`,
        issues: [],
      };
    }
    if (!st.isFile()) {
      return {
        ok: false,
        path,
        message: `policy file must be a regular file: ${path}`,
        issues: [],
      };
    }

    let fd = -1;
    try {
      fd = openSync(
        path,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      );
      if (!fstatSync(fd).isFile()) {
        return {
          ok: false,
          path,
          message: `policy file must be a regular file: ${path}`,
          issues: [],
        };
      }
      raw = readFileSync(fd, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP") {
        return {
          ok: false,
          path,
          message: `policy file must not be a symlink: ${path}`,
          issues: [],
        };
      }
      return { ok: false, path, message: `policy file unreadable: ${path}`, issues: [] };
    } finally {
      if (fd >= 0) closeSync(fd);
    }
  } else {
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      return { ok: false, path, message: `policy file unreadable: ${path}`, issues: [] };
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      path,
      message: `policy file is not valid JSON: ${detail}`,
      issues: [],
    };
  }

  const result = validatePolicy(parsed, {
    ...(options?.deferLocalPrefixCheck ? { deferLocalPrefixCheck: true } : {}),
  });
  if (!result.ok) {
    return {
      ok: false,
      path,
      message: `policy file failed validation: ${path}`,
      issues: result.issues,
    };
  }
  return { ok: true, policy: result.policy, source: "file", path, exists: true, rawContent: raw };
}

function readDefaultPolicyAt(path: string): PolicyRead {
  const result = validatePolicy(readDefaultPolicy());
  if (!result.ok) {
    return {
      ok: false,
      path,
      message: "bundled default policy failed validation",
      issues: result.issues,
    };
  }
  return { ok: true, policy: result.policy, source: "default", path, exists: false };
}

export function loadEffectivePolicy(
  env: Env = process.env,
  options?: { noFollow?: boolean; deferLocalPrefixCheck?: boolean },
): PolicyRead {
  const path = configPath(env);
  if (options?.noFollow) {
    try {
      lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return readDefaultPolicyAt(path);
      }
    }
  } else if (!existsSync(path)) {
    return readDefaultPolicyAt(path);
  }
  return readPolicyFile(path, options);
}

function lstatTarget(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function assertWritableRegularTarget(
  path: string,
  st: Stats | null,
): void {
  if (st === null) return;
  if (st.isSymbolicLink()) {
    throw new PolicyWriteTargetError(`refusing to write policy through symlink: ${path}`);
  }
  if (!st.isFile()) {
    throw new PolicyWriteTargetError(`policy target is not a regular file: ${path}`);
  }
}

function assertExpectedTargetContent(path: string, expected: string | null): void {
  const st = lstatTarget(path);
  assertWritableRegularTarget(path, st);
  if (expected === null) {
    if (st !== null) {
      throw new PolicyWriteTargetError(
        `policy file was created concurrently before write: ${path}`,
      );
    }
    return;
  }
  if (st === null) {
    throw new PolicyWriteTargetError(
      `policy file was removed concurrently before write: ${path}`,
    );
  }
  let fd = -1;
  let current: Buffer;
  try {
    fd = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    if (!fstatSync(fd).isFile()) {
      throw new PolicyWriteTargetError(`policy target is not a regular file: ${path}`);
    }
    current = readFileSync(fd);
  } catch (error) {
    if (error instanceof PolicyWriteTargetError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw new PolicyWriteTargetError(`refusing to write policy through symlink: ${path}`);
    }
    if (code === "ENOENT") {
      throw new PolicyWriteTargetError(
        `policy file was removed concurrently before write: ${path}`,
      );
    }
    throw new PolicyWriteTargetError(`policy file became unreadable before write: ${path}`);
  } finally {
    if (fd >= 0) closeSync(fd);
  }
  if (!current.equals(Buffer.from(expected, "utf8"))) {
    throw new PolicyWriteTargetError(
      `policy file changed concurrently before write: ${path}`,
    );
  }
}

export function writePolicyFile(path: string, json: string, options?: WritePolicyOptions): void {
  const existing = lstatTarget(path);
  assertWritableRegularTarget(path, existing);
  const existingMode = existing === null ? undefined : existing.mode & 0o777;

  if (typeof options?.expectedPreviousContent === "string" && existing === null) {
    throw new PolicyWriteTargetError(`policy file was removed concurrently before write: ${path}`);
  }

  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(
    dir,
    `.${basename(path)}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );

  let fd = -1;
  try {
    // Replacing an existing target starts at 0o600 so permissions are never
    // widened while the temp file is written; fchmod restores the exact mode.
    fd = openSync(
      tmpPath,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        (constants.O_NOFOLLOW ?? 0),
      existingMode !== undefined ? 0o600 : 0o644,
    );
    writeFileSync(fd, json, "utf8");
    fsyncSync(fd);
    if (existingMode !== undefined) fchmodSync(fd, existingMode);
    closeSync(fd);
    fd = -1;

    // Re-check right before rename so a TOCTOU swap onto a symlink or
    // non-regular target fails closed before the rename can replace it, and
    // compare expected bytes when the caller supplied a read snapshot.
    if (options?.expectedPreviousContent !== undefined) {
      assertExpectedTargetContent(path, options.expectedPreviousContent);
    } else {
      assertWritableRegularTarget(path, lstatTarget(path));
    }
    renameSync(tmpPath, path);
  } catch (error) {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // best-effort close of the failed temp file
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // the temp file may not exist when open failed
    }
    throw error;
  }
}
