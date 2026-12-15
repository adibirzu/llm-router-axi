/**
 * Private-gateway launcher: runs a loopback-only OpenCode child whose API
 * key never leaves the box.
 *
 * The flow is deliberately paranoid:
 *  1. Validate credentials strictly (redacted failures, never raw secrets).
 *  2. Take a concurrency lease.
 *  3. Verify the gateway actually serves the configured alias.
 *  4. Build an isolated home/xdg tree plus a one-shot nonce file.
 *  5. Start a loopback-only HTTP proxy that holds the upstream credentials
 *     and injects them server-side; the child talks to this proxy only.
 *  6. Spawn the child under a hardened Seatbelt profile.
 *
 * The nonce never enters the child's environment: the child only sees the
 * nonce *file path*, and the proxy unlinks the file before the upstream
 * request is made. No raw credential or upstream URL is ever logged or
 * included in any result.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { Readable, type Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import {
  acquirePrivateGatewaySlot,
  activePrivateGatewaySlots,
  buildPrivateGatewayLaunchSpec,
  loadPrivateGatewayCredentials,
  releasePrivateGatewaySlot,
  verifyPrivateGatewayModel,
} from "./private-gateway.js";
import type { PrivateGatewayConfig } from "./policy/types.js";

/** Hardened error type for every launch-time failure. The reason never carries raw secrets. */
export class PrivateGatewayLaunchError extends Error {
  readonly code: string;
  readonly spawned: boolean;

  constructor(code: string, message: string, opts?: { spawned?: boolean }) {
    super(message);
    this.name = "PrivateGatewayLaunchError";
    this.code = code;
    this.spawned = opts?.spawned === true;
  }
}

export interface SpawnedLaunchRequest {
  bin: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  seatbeltProfile: string | null;
  signal?: AbortSignal;
  shutdownGraceMs?: number;
}

export interface LaunchRunnerResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  spawned?: boolean;
}

export type LaunchRunner = (
  req: SpawnedLaunchRequest,
  onSpawn: (pid: number) => void,
) => Promise<LaunchRunnerResult>;

export type PeerPidResolver = (
  clientPort: number,
  proxyPort: number,
  spawnedPid: number,
) => boolean | Promise<boolean>;

export interface BuildSeatbeltProfileOptions {
  opencodeBin?: string;
  tmpDir: string;
  cwd: string;
  allowRw?: string[];
  proxyPort?: number;
  standalonePort?: number;
  secretDirs?: string[];
}

export interface LaunchPrivateGatewayOptions {
  gatewayName: string;
  provider?: string;
  harness?: string;
  model: string;
  cwd?: string;
  args?: string[];
  allowRw?: string[];
  opencodeBin?: string;
  config: PrivateGatewayConfig;
  gateways?: Record<string, PrivateGatewayConfig>;
  stateFile?: string;
  fetchImpl?: typeof fetch;
  runChild?: LaunchRunner;
  resolvePeerPid?: PeerPidResolver;
  signal?: AbortSignal;
  executionTimeoutMs?: number;
  readinessTimeoutMs?: number;
  shutdownGraceMs?: number;
  standaloneServerMode?: "auto" | "pinned" | "direct";
  allocateStandalonePort?: () => Promise<number>;
  verifyStandaloneListener?: (
    port: number,
    serverPid: number,
    canonicalBin: string,
    signal?: AbortSignal,
  ) => boolean | Promise<boolean>;
}

export interface LaunchPrivateGatewayResult {
  ok: boolean;
  spawned: boolean;
  exitCode: number;
  leaseId: string;
  proxyPort: number;
  activeSlotsDuringRun: number;
  activeSlotsAfter: number;
  stdout: string;
  stderr: string;
  cleanupWarning?: string;
}

/* ----------------------------------------------------------------------- */
/* Seatbelt profile                                                        */
/* ----------------------------------------------------------------------- */

/** Escape a path for inclusion in an SBPL path literal. */
function escapeSbplPath(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** Resolve `p`, then add its realpath when it differs. Deduplicated. */
function expandPaths(p: string): string[] {
  const resolved = resolve(p);
  const out = new Set<string>([resolved]);
  try {
    const real = realpathSync(resolved);
    if (real !== resolved) out.add(real);
  } catch {
    // Path does not exist — the resolved path still earns an allow rule.
  }
  return [...out];
}

/**
 * Collect the home roots that must never leak into the child: `homedir()`
 * plus the account home via `userInfo()` (when readable). Deduplicated while
 * preserving insertion order. Never hardcodes an absolute home path.
 */
function resolveHomeRoots(): string[] {
  const roots = new Set<string>();
  roots.add(homedir());
  try {
    const accountHome = userInfo().homedir;
    if (typeof accountHome === "string" && accountHome.length > 0) {
      roots.add(accountHome);
    }
  } catch {
    // Account lookup unavailable — homedir() alone still applies.
  }
  return [...roots];
}

/**
 * Resolve the default opencode executable: `~/.opencode/bin/opencode` under
 * `homedir()`, else under the account home from `userInfo()`, else the
 * homedir() path as a last resort.
 */
function resolveDefaultOpencodeBin(): string {
  for (const root of resolveHomeRoots()) {
    const candidate = join(root, ".opencode", "bin", "opencode");
    try {
      if (existsSync(candidate)) return candidate;
    } catch {
      // Treat unreadable candidates as absent.
    }
  }
  return join(homedir(), ".opencode", "bin", "opencode");
}

const SYSTEM_FORBIDDEN_GRANT_ROOTS = new Set([
  "/",
  "/Users",
  "/home",
  "/private",
  "/var",
  "/private/var",
  "/tmp",
  "/private/tmp",
  "/etc",
  "/private/etc",
  "/System",
  "/Library",
  "/Applications",
  "/opt",
  "/usr",
  "/Volumes",
  "/bin",
  "/sbin",
  "/dev",
]);

const WORKSPACE_CONTAINER_SUBPATHS: string[][] = [
  ["orca"],
  ["orca", "workspaces"],
  ["dev"],
];

const SECRET_HOME_SUBPATHS: string[][] = [
  [".config", "orca", "secrets"],
  [".config", "opencode"],
  [".local", "share", "opencode"],
  [".ssh"],
  [".aws"],
  [".orca"],
  [".config", "llm-router-axi"],
  [".claude"],
  [".codex"],
  [".config", "gh"],
];

/** Canonicalize a path via realpathSync on the path or its deepest existing ancestor. */
function canonicalizePath(rawPath: string): string {
  const resolved = resolve(rawPath);
  try {
    return realpathSync(resolved);
  } catch {
    // Walk upward to the deepest existing ancestor so symlinks in parent
    // directories are still resolved before bounding checks run.
    const suffix: string[] = [];
    let current = resolved;
    for (;;) {
      const parent = dirname(current);
      if (parent === current) return resolved;
      suffix.unshift(current.slice(parent === "/" ? 1 : parent.length + 1));
      current = parent;
      try {
        const realAncestor = realpathSync(current);
        return join(realAncestor, ...suffix);
      } catch {
        // Keep walking up.
      }
    }
  }
}

function isSameOrDescendant(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root === "/" ? "/" : `${root}/`);
}

function isSameOrAncestor(candidate: string, target: string): boolean {
  return candidate === target || target.startsWith(candidate === "/" ? "/" : `${candidate}/`);
}

function validateWorkspaceGrant(
  rawPath: string,
  label: string,
  expandedHomeRoots: string[],
  explicitSecretDirs: string[],
  rejectExplicitSecretAncestors: boolean,
): string {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new PrivateGatewayLaunchError(
      "private_gateway_invalid_workspace",
      `${label} must be a non-empty bounded workspace directory`,
    );
  }
  const canonical = canonicalizePath(rawPath);
  if (SYSTEM_FORBIDDEN_GRANT_ROOTS.has(canonical) || dirname(canonical) === canonical) {
    throw new PrivateGatewayLaunchError(
      "private_gateway_invalid_workspace",
      `${label} must be a bounded workspace directory, not a system root`,
    );
  }
  const tmpRoots = expandPaths(tmpdir());
  if (tmpRoots.some((tmpRoot) => canonical === tmpRoot)) {
    throw new PrivateGatewayLaunchError(
      "private_gateway_invalid_workspace",
      `${label} must be a dedicated workspace directory, not the shared temp root`,
    );
  }
  for (const homeRoot of expandedHomeRoots) {
    const canonicalHome = canonicalizePath(homeRoot);
    if (isSameOrAncestor(canonical, canonicalHome)) {
      throw new PrivateGatewayLaunchError(
        "private_gateway_invalid_workspace",
        `${label} must not be the home directory or an ancestor of it`,
      );
    }
    for (const parts of WORKSPACE_CONTAINER_SUBPATHS) {
      const container = canonicalizePath(join(canonicalHome, ...parts));
      if (isSameOrAncestor(canonical, container)) {
        throw new PrivateGatewayLaunchError(
          "private_gateway_invalid_workspace",
          `${label} must not reopen a sibling workspace container`,
        );
      }
    }
    for (const parts of SECRET_HOME_SUBPATHS) {
      const secret = canonicalizePath(join(canonicalHome, ...parts));
      if (isSameOrDescendant(canonical, secret) || isSameOrAncestor(canonical, secret)) {
        throw new PrivateGatewayLaunchError(
          "private_gateway_invalid_workspace",
          `${label} must not overlap a protected credential directory`,
        );
      }
    }
  }
  for (const secretDir of explicitSecretDirs) {
    const canonicalSecret = canonicalizePath(secretDir);
    if (
      isSameOrDescendant(canonical, canonicalSecret) ||
      (rejectExplicitSecretAncestors && isSameOrAncestor(canonical, canonicalSecret))
    ) {
      throw new PrivateGatewayLaunchError(
        "private_gateway_invalid_workspace",
        `${label} must not overlap a protected credential directory`,
      );
    }
  }
  return canonical;
}

/** Extract a `#!` interpreter path from a script executable, if present. */
function readShebangInterpreter(binPath: string): string | null {
  let fd: number | undefined;
  try {
    const st = statSync(binPath);
    if (!st.isFile()) return null;
    fd = openSync(binPath, 0);
    const buf = Buffer.alloc(256);
    const bytes = readSync(fd, buf, 0, buf.length, 0);
    if (bytes < 3) return null;
    const head = buf.subarray(0, bytes).toString("utf8");
    if (!head.startsWith("#!")) return null;
    const firstLine = head.slice(2).split(/\r?\n/, 1)[0]?.trim() ?? "";
    if (firstLine.length === 0) return null;
    const interp = firstLine.split(/\s+/, 1)[0] ?? "";
    return interp.startsWith("/") ? interp : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Build the Seatbelt profile applied to the child under macOS Seatbelt.
 * Never hardcodes an absolute home path — everything derives from
 * `homedir()` at call time. Enforces an explicit deny-by-default read/write
 * and network baseline with bounded workspace grants.
 */
export function buildSeatbeltProfile(opts: BuildSeatbeltProfileOptions): string {
  // Home roots that must never leak into the child: homedir() plus the
  // account home from userInfo(). Each root is expanded with realpath rules.
  const roots = resolveHomeRoots();
  const expandedRoots = [...new Set(roots.flatMap((r) => expandPaths(r)))];
  const explicitSecretDirs = opts.secretDirs ?? [];

  // Validate caller-provided workspace and grant roots against canonical realpaths.
  validateWorkspaceGrant(opts.cwd, "cwd", expandedRoots, explicitSecretDirs, false);
  for (const rw of opts.allowRw ?? []) {
    validateWorkspaceGrant(rw, "--allow-rw", expandedRoots, explicitSecretDirs, false);
  }

  const lines: string[] = [
    "(version 1)",
    "(allow default)",
    // Deny all network activity (inbound, outbound, and Unix sockets) by
    // default, then punch only the per-launch loopback TCP proxy port.
    "(deny network*)",
  ];

  if (
    typeof opts.proxyPort === "number" &&
    Number.isInteger(opts.proxyPort) &&
    opts.proxyPort > 0 &&
    opts.proxyPort <= 65535
  ) {
    lines.push(`(allow network-outbound (remote tcp "localhost:${opts.proxyPort}"))`);
  }

  if (
    typeof opts.standalonePort === "number" &&
    Number.isInteger(opts.standalonePort) &&
    opts.standalonePort > 0 &&
    opts.standalonePort <= 65535
  ) {
    lines.push(`(allow network-bind (local tcp "localhost:${opts.standalonePort}"))`);
    lines.push(`(allow network-inbound (local tcp "localhost:${opts.standalonePort}"))`);
    lines.push(`(allow network-outbound (remote tcp "localhost:${opts.standalonePort}"))`);
  }

  // Deny all filesystem writes globally by default; only explicitly required
  // scratch/workspace paths and /dev/null are re-opened below.
  lines.push("(deny file-write*)");
  lines.push('(allow file-write* (literal "/dev/null"))');

  // Deny all filesystem reads globally by default; only minimal OS/runtime
  // files, the bounded workspace/tmp grants, and the target executable are
  // explicitly re-opened below.
  lines.push("(deny file-read*)");
  lines.push("(allow file-read-metadata)");
  lines.push(
    '(allow file-read* (literal "/") (literal "/tmp") (subpath "/System") (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/Library/Frameworks") (subpath "/Library/Apple") (subpath "/private/var/db/timezone") (subpath "/private/var/db/dyld") (subpath "/private/var/run") (subpath "/var/run") (subpath "/dev") (subpath "/private/etc/ssl") (subpath "/etc/ssl") (literal "/etc/hosts") (literal "/private/etc/hosts") (literal "/etc/resolv.conf") (literal "/private/etc/resolv.conf") (subpath "/opt/homebrew") (subpath "/usr/local"))',
  );

  // Deny sibling workspace trees BEFORE allowPaths so only the explicitly
  // requested cwd/allowRw workspace is opened, not sibling repos.
  const workspaceSubpaths: string[][] = [
    ["orca", "workspaces"],
    ["dev"],
  ];
  for (const root of expandedRoots) {
    for (const parts of workspaceSubpaths) {
      lines.push(`(deny file-read* (subpath "${escapeSbplPath(join(root, ...parts))}"))`);
    }
  }

  // Allowed paths and their read-metadata ancestor chain (with fixed-parent termination guard).
  const allowPaths = [opts.tmpDir, opts.cwd, ...(opts.allowRw ?? [])];
  const rootPrefixes = expandedRoots.map((r) => (r.endsWith("/") ? r : `${r}/`));
  const metadataAncestors = new Set<string>();
  for (const p of allowPaths) {
    let current = dirname(resolve(p));
    while (rootPrefixes.some((prefix) => current.startsWith(prefix))) {
      if (!metadataAncestors.has(current)) {
        metadataAncestors.add(current);
        lines.push(`(allow file-read-metadata (literal "${escapeSbplPath(current)}"))`);
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  for (const p of allowPaths) {
    for (const path of expandPaths(p)) {
      lines.push(`(allow file-read* (subpath "${escapeSbplPath(path)}"))`);
      lines.push(`(allow file-write* (subpath "${escapeSbplPath(path)}"))`);
    }
  }

  if (opts.opencodeBin) {
    const expandedBinPaths = expandPaths(opts.opencodeBin);
    for (const path of expandedBinPaths) {
      lines.push(`(allow file-read* (literal "${escapeSbplPath(path)}"))`);
    }
    // If the target executable is a script (e.g. #!/path/to/node), allow only
    // its interpreter binary literal and sibling lib/ directory.
    const shebangInterp = readShebangInterpreter(opts.opencodeBin);
    if (shebangInterp) {
      for (const interpPath of expandPaths(shebangInterp)) {
        lines.push(`(allow file-read* (literal "${escapeSbplPath(interpPath)}"))`);
        const interpLib = join(dirname(dirname(interpPath)), "lib");
        if (existsSync(interpLib)) {
          lines.push(`(allow file-read* (subpath "${escapeSbplPath(interpLib)}"))`);
        }
      }
    }
  }

  // Final hard deny for sensitive home credential dirs AND explicit secret dirs.
  // Emitting these last is load-bearing: Seatbelt uses last-match-wins, so an
  // ancestor tmpDir/cwd/allowRw allow rule can never expose credentials.
  for (const root of expandedRoots) {
    for (const parts of SECRET_HOME_SUBPATHS) {
      const target = escapeSbplPath(join(root, ...parts));
      lines.push(`(deny file-read* (subpath "${target}"))`);
      lines.push(`(deny file-write* (subpath "${target}"))`);
    }
  }
  for (const secretDir of explicitSecretDirs) {
    for (const p of expandPaths(secretDir)) {
      lines.push(`(deny file-read* (subpath "${escapeSbplPath(p)}"))`);
      lines.push(`(deny file-write* (subpath "${escapeSbplPath(p)}"))`);
    }
  }

  return lines.join("\n");
}

/** Probe whether macOS Seatbelt is available and able to run a trivial command. */
export function canApplySeatbelt(): boolean {
  if (process.platform !== "darwin") return false;
  try {
    const result = spawnSync(
      "/usr/bin/sandbox-exec",
      ["-p", "(version 1)(allow default)", "/usr/bin/true"],
      { stdio: "ignore" },
    );
    return result.status === 0;
  } catch {
    return false;
  }
}

/* ----------------------------------------------------------------------- */
/* Child runner                                                            */
/* ----------------------------------------------------------------------- */

const SHEBANG_HEADER_BYTES = 512;
const MAX_SHEBANG_DEPTH = 8;
const MAX_ENV_PARSE_STEPS = 256;
const DARWIN_DEFAULT_PATH = "/usr/bin:/bin";

function isExecutableRegularFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveExecutableCandidates(
  bin: string,
  cwd: string,
  pathEnv: string | null | undefined,
): string[] {
  if (bin.length === 0) return [];
  if (bin.includes("/") || bin.includes("\\")) {
    const candidate = resolve(cwd, bin);
    return isExecutableRegularFile(candidate) ? [candidate] : [];
  }
  if (pathEnv === null) return [];
  const searchPath = pathEnv === undefined ? DARWIN_DEFAULT_PATH : pathEnv;
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const dirEntry of searchPath.split(delimiter)) {
    const searchDir = dirEntry.length === 0 ? cwd : dirEntry;
    const candidate = resolve(cwd, searchDir, bin);
    if (!seen.has(candidate) && isExecutableRegularFile(candidate)) {
      seen.add(candidate);
      candidates.push(candidate);
    }
  }
  return candidates;
}

function splitEnvString(raw: string, initialEnv: ReadonlyMap<string, string>): string[] | null {
  const tokens: string[] = [];
  let current = "";
  let hasCurrent = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === undefined) break;

    if (quote === "'") {
      if (ch === "'") {
        quote = null;
        continue;
      }
      if (ch === "\\") {
        if (i + 1 >= raw.length) return null;
        const next = raw[i + 1];
        if (next === "'" || next === "\\") {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
        continue;
      }
      current += ch;
      continue;
    }

    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === "\\") {
        if (i + 1 >= raw.length) return null;
        const next = raw[i + 1];
        i += 1;
        switch (next) {
          case "f": current += "\f"; break;
          case "n": current += "\n"; break;
          case "r": current += "\r"; break;
          case "t": current += "\t"; break;
          case "v": current += "\v"; break;
          case "#": current += "#"; break;
          case "$": current += "$"; break;
          case "_": current += " "; break;
          case '"': current += '"'; break;
          case "'": current += "'"; break;
          case "\\": current += "\\"; break;
          default: return null;
        }
        continue;
      }
      if (ch === "$") {
        if (raw[i + 1] !== "{") return null;
        const closeIdx = raw.indexOf("}", i + 2);
        if (closeIdx === -1) return null;
        const varName = raw.slice(i + 2, closeIdx);
        if (varName.length === 0) return null;
        current += initialEnv.get(varName) ?? "";
        i = closeIdx;
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === " " || ch === "\t") {
      if (hasCurrent) {
        tokens.push(current);
        current = "";
        hasCurrent = false;
      }
      continue;
    }
    if (ch === "#" && !hasCurrent) {
      break;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasCurrent = true;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= raw.length) return null;
      const next = raw[i + 1];
      i += 1;
      if (next === "c") {
        break;
      }
      if (next === "_") {
        if (hasCurrent) {
          tokens.push(current);
          current = "";
          hasCurrent = false;
        }
        continue;
      }
      hasCurrent = true;
      switch (next) {
        case "f": current += "\f"; break;
        case "n": current += "\n"; break;
        case "r": current += "\r"; break;
        case "t": current += "\t"; break;
        case "v": current += "\v"; break;
        case "#": current += "#"; break;
        case "$": current += "$"; break;
        case '"': current += '"'; break;
        case "'": current += "'"; break;
        case "\\": current += "\\"; break;
        default: return null;
      }
      continue;
    }
    if (ch === "$") {
      if (raw[i + 1] !== "{") return null;
      const closeIdx = raw.indexOf("}", i + 2);
      if (closeIdx === -1) return null;
      const varName = raw.slice(i + 2, closeIdx);
      if (varName.length === 0) return null;
      current += initialEnv.get(varName) ?? "";
      hasCurrent = true;
      i = closeIdx;
      continue;
    }
    current += ch;
    hasCurrent = true;
  }

  if (quote !== null) return null;
  if (hasCurrent) tokens.push(current);
  return tokens;
}

function parseEnvTarget(
  args: string[],
  initialEnv: ReadonlyMap<string, string>,
): { target: string; searchPath: string | null | undefined; usesAltPath: boolean; childEnv: Map<string, string> } | null {
  const effectiveEnv = new Map<string, string>(initialEnv);
  let altPath: string | undefined;
  let endOfOptions = false;
  let steps = 0;
  const queue = [...args];

  for (let i = 0; i < queue.length; i += 1) {
    steps += 1;
    if (steps > MAX_ENV_PARSE_STEPS) return null;
    const token = queue[i];
    if (token === undefined) break;

    if (!endOfOptions) {
      if (token === "--") {
        endOfOptions = true;
        continue;
      }
      if (token === "-") {
        effectiveEnv.clear();
        continue;
      }
      if (token.startsWith("-") && token.length > 1) {
        if (token.startsWith("--")) return null;
        for (let j = 1; j < token.length; j += 1) {
          const opt = token[j];
          const rest = token.slice(j + 1);
          if (opt === "i") {
            effectiveEnv.clear();
            continue;
          }
          if (opt === "v") {
            continue;
          }
          if (opt === "u") {
            let name: string | undefined;
            if (rest.length > 0) {
              name = rest;
            } else {
              if (i + 1 >= queue.length) return null;
              i += 1;
              name = queue[i];
            }
            if (!name || name.includes("=")) return null;
            effectiveEnv.delete(name);
            break;
          }
          if (opt === "P") {
            let nextAltPath: string | undefined;
            if (rest.length > 0) {
              nextAltPath = rest;
            } else {
              if (i + 1 >= queue.length) return null;
              i += 1;
              nextAltPath = queue[i];
            }
            if (nextAltPath === undefined) return null;
            altPath = nextAltPath;
            break;
          }
          if (opt === "S") {
            let splitRaw: string | undefined;
            if (rest.length > 0) {
              splitRaw = rest;
            } else {
              if (i + 1 >= queue.length) return null;
              i += 1;
              splitRaw = queue[i];
            }
            if (splitRaw === undefined) return null;
            const splitTokens = splitEnvString(splitRaw, initialEnv);
            if (!splitTokens) return null;
            queue.splice(i + 1, 0, ...splitTokens);
            break;
          }
          return null;
        }
        continue;
      }
    }

    if (token.startsWith("=")) return null;
    const eqIdx = token.indexOf("=");
    if (eqIdx > 0) {
      endOfOptions = true;
      const name = token.slice(0, eqIdx);
      const value = token.slice(eqIdx + 1);
      effectiveEnv.set(name, value);
      continue;
    }

    return {
      target: token,
      searchPath: altPath !== undefined
        ? (altPath.length === 0 ? null : altPath)
        : effectiveEnv.get("PATH"),
      usesAltPath: altPath !== undefined,
      childEnv: effectiveEnv,
    };
  }

  return null;
}

type HeaderValidationOutcome = "valid" | "fallback" | "stop";

function resolveAndValidateExecutable(
  bin: string,
  cwd: string,
  pathEnv: string | null | undefined,
  env: ReadonlyMap<string, string>,
  visited: Set<string>,
  depth: number,
  stopOnFirstCandidate: boolean,
): string | null {
  const candidates = resolveExecutableCandidates(bin, cwd, pathEnv);
  if (candidates.length === 0) return null;
  if (stopOnFirstCandidate) {
    const first = candidates[0];
    return first !== undefined && validateExecutableHeader(first, cwd, env, visited, depth) === "valid"
      ? first
      : null;
  }
  for (const candidate of candidates) {
    const outcome = validateExecutableHeader(candidate, cwd, env, visited, depth);
    if (outcome === "valid") return candidate;
    if (outcome === "stop") return null;
  }
  return null;
}

function validateExecutableHeader(
  execPath: string,
  cwd: string,
  env: ReadonlyMap<string, string>,
  visited: Set<string>,
  depth: number,
): HeaderValidationOutcome {
  if (depth > MAX_SHEBANG_DEPTH) return "stop";
  let canonical: string;
  try {
    canonical = realpathSync(execPath);
  } catch {
    return "fallback";
  }
  if (visited.has(canonical)) return "stop";

  let fd: number | undefined;
  let headBuf: Buffer;
  let bytesRead: number;
  try {
    fd = openSync(execPath, fsConstants.O_RDONLY);
    headBuf = Buffer.alloc(SHEBANG_HEADER_BYTES);
    bytesRead = readSync(fd, headBuf, 0, headBuf.length, 0);
  } catch {
    return "fallback";
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }

  if (bytesRead < 2 || headBuf[0] !== 0x23 || headBuf[1] !== 0x21) {
    return "valid";
  }

  const head = headBuf.subarray(0, bytesRead).toString("utf8");
  const nlIdx = head.indexOf("\n");
  const rawFirstLine = nlIdx === -1 ? head.slice(2) : head.slice(2, nlIdx);
  if (rawFirstLine.includes("\0")) return "stop";

  const tokens = rawFirstLine.split(/[ \t]+/).filter((token) => token.length > 0);
  const interp = tokens[0];
  if (!interp) return "stop";

  const interpPath = resolve(cwd, interp);
  if (!isExecutableRegularFile(interpPath)) return "fallback";

  const nextVisited = new Set(visited);
  nextVisited.add(canonical);

  if (validateExecutableHeader(interpPath, cwd, env, nextVisited, depth + 1) !== "valid") {
    return "stop";
  }

  if (basename(interpPath) === "env") {
    const envTarget = parseEnvTarget(tokens.slice(1), env);
    if (!envTarget) return "stop";
    return resolveAndValidateExecutable(
      envTarget.target,
      cwd,
      envTarget.searchPath,
      envTarget.childEnv,
      nextVisited,
      depth + 1,
      envTarget.usesAltPath,
    )
      ? "valid"
      : "stop";
  }

  return "valid";
}

function resolveExecutableTarget(
  bin: string,
  cwd: string,
  env: Record<string, string | undefined>,
): string | null {
  const envMap = new Map<string, string>();
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") envMap.set(key, value);
  }
  return resolveAndValidateExecutable(
    bin,
    cwd,
    envMap.get("PATH"),
    envMap,
    new Set<string>(),
    0,
    false,
  );
}

function isResolvableExecutable(
  bin: string,
  cwd: string,
  env: Record<string, string | undefined>,
): boolean {
  return resolveExecutableTarget(bin, cwd, env) !== null;
}

const MACHO_MAGICS = new Set<number>([
  0xfeedface, // MH_MAGIC
  0xcefaedfe, // MH_CIGAM
  0xfeedfacf, // MH_MAGIC_64
  0xcffaedfe, // MH_CIGAM_64
  0xcafebabe, // FAT_MAGIC
  0xbebafeca, // FAT_CIGAM
  0xcafebabf, // FAT_MAGIC_64
  0xbfbafeca, // FAT_CIGAM_64
]);

/** Inspect an already-resolved executable path to classify its launcher capability. */
function classifyExecutable(resolvedPath: string): { canonicalPath: string; kind: "script" | "native" | "other" } {
  const canonicalPath = canonicalizePath(resolvedPath);
  if (readShebangInterpreter(canonicalPath) !== null) {
    return { canonicalPath, kind: "script" };
  }
  let fd: number | undefined;
  try {
    fd = openSync(canonicalPath, fsConstants.O_RDONLY);
    const buf = Buffer.alloc(4);
    const bytes = readSync(fd, buf, 0, 4, 0);
    if (bytes === 4) {
      const magic = buf.readUInt32BE(0);
      if (MACHO_MAGICS.has(magic)) {
        return { canonicalPath, kind: "native" };
      }
    }
  } catch {
    // Fall through to "other".
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
  return { canonicalPath, kind: "other" };
}

/**
 * Terminate a child process with a bounded grace period (`SIGTERM` -> `SIGKILL` ->
 * forced stdio stream destruction) so inherited open pipes can never stall teardown.
 */
function terminateChildBounded(
  child: ChildProcess,
  isClosed: () => boolean,
  graceMs = 2000,
  killDrainMs = 500,
): Promise<void> {
  if (isClosed()) return Promise.resolve();
  return new Promise<void>((resolveStop) => {
    let settled = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;

    const destroyStreams = () => {
      try { child.stdin?.destroy(); } catch { /* ignore */ }
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { child.stderr?.destroy(); } catch { /* ignore */ }
      const extra = child.stdio[3];
      if (extra && "destroy" in extra && typeof extra.destroy === "function") {
        try { extra.destroy(); } catch { /* ignore */ }
      }
    };

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (drainTimer) clearTimeout(drainTimer);
      child.removeListener("close", onClose);
      resolveStop();
    };

    const onClose = () => finish();
    child.once("close", onClose);

    const killTimer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      drainTimer = setTimeout(() => {
        destroyStreams();
        finish();
      }, killDrainMs);
    }, graceMs);

    try { child.stdin?.end(); } catch { /* ignore */ }
    if (child.exitCode !== null || child.signalCode !== null) {
      // Process already exited; wait only for bounded pipe drain.
      clearTimeout(killTimer);
      drainTimer = setTimeout(() => {
        destroyStreams();
        finish();
      }, killDrainMs);
      return;
    }
    try {
      child.kill("SIGTERM");
    } catch {
      destroyStreams();
      finish();
    }
  });
}

/**
 * Default child spawn. Fails CLOSED whenever macOS Seatbelt (`/usr/bin/sandbox-exec`)
 * is unavailable, on non-darwin platforms lacking enforced containment, or when
 * no Seatbelt profile is supplied. Never executes the child directly unsandboxed.
 * Reports `spawned: false` cleanly when the target executable fails to spawn so
 * pre-spawn failures remain distinct from actual child exits.
 */
export function defaultLaunchRunner(
  req: SpawnedLaunchRequest,
  onSpawn: (pid: number) => void,
): Promise<{ spawned: boolean; exitCode: number; stdout: string; stderr: string }> {
  if (process.platform !== "darwin") {
    return Promise.reject(
      new PrivateGatewayLaunchError(
        "private_gateway_isolation_unavailable",
        "private gateway child isolation requires macOS Seatbelt (/usr/bin/sandbox-exec); refusing to launch unsandboxed",
      ),
    );
  }
  if (!req.seatbeltProfile || req.seatbeltProfile.trim().length === 0) {
    return Promise.reject(
      new PrivateGatewayLaunchError(
        "private_gateway_isolation_unavailable",
        "private gateway child isolation requires a non-empty Seatbelt profile; refusing to launch unsandboxed",
      ),
    );
  }
  if (!canApplySeatbelt()) {
    return Promise.reject(
      new PrivateGatewayLaunchError(
        "private_gateway_isolation_unavailable",
        "macOS Seatbelt (/usr/bin/sandbox-exec) is unavailable; refusing to launch unsandboxed",
      ),
    );
  }
  if (req.signal?.aborted) {
    return Promise.reject(
      new PrivateGatewayLaunchError(
        "private_gateway_cancelled",
        "private gateway launch cancelled before client start",
      ),
    );
  }
  if (!isResolvableExecutable(req.bin, req.cwd, req.env)) {
    return Promise.resolve({ spawned: false, exitCode: 1, stdout: "", stderr: "" });
  }
  const profile = req.seatbeltProfile;
  return new Promise((resolvePromise) => {
    const child = spawn(
      "/usr/bin/sandbox-exec",
      ["-f", "/dev/fd/3", req.bin, ...req.args],
      {
        stdio: ["ignore", "pipe", "pipe", "pipe"],
        cwd: req.cwd,
        env: req.env,
      },
    );
    const fd3 = child.stdio[3] as Writable | undefined;
    if (fd3) {
      fd3.once("error", () => {
        // Seatbelt profile write failed — the child will surface its own
        // error or exit code via the event handlers below.
      });
      fd3.end(profile);
    }

    if (child.pid !== undefined) onSpawn(child.pid);

    let stdout = "";
    let stderr = "";
    let settled = false;
    let closed = false;
    let aborted = false;

    const stdoutDecoder = new TextDecoder("utf-8");
    const stderrDecoder = new TextDecoder("utf-8");
    const childStdout = child.stdout;
    const childStderr = child.stderr;
    if (childStdout) {
      childStdout.on("data", (chunk: Buffer) => { stdout += stdoutDecoder.decode(chunk, { stream: true }); });
    }
    if (childStderr) {
      childStderr.on("data", (chunk: Buffer) => { stderr += stderrDecoder.decode(chunk, { stream: true }); });
    }

    const cleanupAbort = () => {
      if (req.signal) req.signal.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      const graceMs = req.shutdownGraceMs ?? 2000;
      void terminateChildBounded(child, () => closed, graceMs).then(() => {
        if (settled) return;
        settled = true;
        cleanupAbort();
        stdout += stdoutDecoder.decode();
        stderr += stderrDecoder.decode();
        resolvePromise({ spawned: true, exitCode: 1, stdout, stderr });
      });
    };

    if (req.signal) {
      if (req.signal.aborted) {
        onAbort();
      } else {
        req.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    child.once("error", () => {
      closed = true;
      if (settled) return;
      settled = true;
      cleanupAbort();
      resolvePromise({ spawned: false, exitCode: 1, stdout: "", stderr: "" });
    });
    child.once("close", (code) => {
      closed = true;
      if (settled) return;
      settled = true;
      cleanupAbort();
      stdout += stdoutDecoder.decode();
      stderr += stderrDecoder.decode();
      resolvePromise({ spawned: true, exitCode: aborted ? 1 : (code ?? 1), stdout, stderr });
    });
  });
}

/* ----------------------------------------------------------------------- */
/* Peer-PID resolution                                                     */
/* ----------------------------------------------------------------------- */

interface ProxyContext {
  alias: string;
  noncePath: string;
  localNonce: string;
  spawnedPid: number | undefined;
  peerCheck: PeerPidResolver | undefined;
  proxyPort: number;
  baseUrl: string;
  apiKey: string;
  secretNeedles: string[];
  fetchImpl: typeof fetch | undefined;
}

const REDACTED_MARKER = "[REDACTED]";

/** Allocate a free loopback TCP port on 127.0.0.1 for a pinned standalone server. */
async function allocateLoopbackPort(): Promise<number> {
  const probe = createNetServer();
  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      probe.once("error", rejectListen);
      probe.listen(0, "127.0.0.1", () => {
        probe.removeListener("error", rejectListen);
        resolveListen();
      });
    });
    const addr = probe.address();
    if (!addr || typeof addr === "string") {
      throw new PrivateGatewayLaunchError(
        "private_gateway_unavailable",
        "failed to allocate standalone loopback port",
      );
    }
    return addr.port;
  } finally {
    await new Promise<void>((resolveClose) => {
      probe.close(() => resolveClose());
    });
  }
}

const MAX_READINESS_LINE_BYTES = 16 * 1024;
const MAX_SERVER_STDERR_BYTES = 8 * 1024;
const MAX_STANDALONE_BIND_ATTEMPTS = 3;

interface SandboxedStandaloneServer {
  url: string;
  pid: number;
  stop: () => Promise<void>;
  onUnexpectedExit: (listener: () => void) => () => void;
}

/** Parse `lsof -F pn` output for LISTEN sockets bound to the given loopback port. */
function parseLsofListenerPids(text: string, port: number): Set<number> {
  const matches = new Set<number>();
  const allowedNames = new Set([
    `127.0.0.1:${port}`,
    `[::1]:${port}`,
    `localhost:${port}`,
    `*:${port}`,
  ]);
  let currentPid: number | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("p")) {
      const pid = Number(line.slice(1).trim());
      currentPid = Number.isInteger(pid) && pid > 0 ? pid : undefined;
    } else if (line.startsWith("n") && currentPid !== undefined && currentPid !== process.pid) {
      if (allowedNames.has(line.slice(1).trim())) {
        matches.add(currentPid);
      }
    }
  }
  return matches;
}

/** Run a short OS diagnostic command asynchronously with explicit timeout + AbortSignal cancellation. */
function runBoundedCommandAsync(
  bin: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ status: number | null; stdout: string }> {
  if (signal?.aborted) return Promise.resolve({ status: null, stdout: "" });
  return new Promise((resolveCmd) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    let closed = false;
    let settled = false;
    const decoder = new TextDecoder("utf-8");
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += decoder.decode(chunk, { stream: true });
    });

    const finish = (status: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      stdout += decoder.decode();
      resolveCmd({ status, stdout });
    };

    const killAndFinish = () => {
      void terminateChildBounded(child, () => closed, 100, 150).then(() => finish(null));
    };

    const onAbort = () => killAndFinish();
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => killAndFinish(), timeoutMs);

    child.once("error", () => {
      closed = true;
      finish(null);
    });
    child.once("close", (code) => {
      closed = true;
      finish(code);
    });
  });
}

function cancellableDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolveDelay) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolveDelay();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolveDelay();
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function findListenerPidAsync(port: number, signal?: AbortSignal): Promise<number | null> {
  const result = await runBoundedCommandAsync(
    "/usr/sbin/lsof",
    ["-nP", "-a", `-iTCP:${port}`, "-sTCP:LISTEN", "-F", "pn"],
    2000,
    signal,
  );
  if (signal?.aborted) return null;
  const matches = parseLsofListenerPids(result.stdout, port);
  if (matches.size !== 1) return null;
  const [pid] = [...matches];
  return pid;
}

async function readParentPidAsync(pid: number, signal?: AbortSignal): Promise<number | null> {
  const result = await runBoundedCommandAsync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], 2000, signal);
  if (signal?.aborted || result.status !== 0) return null;
  const text = result.stdout.trim();
  if (text.length === 0) return null;
  const ppid = Number(text);
  return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
}

async function isDescendantOrSelfAsync(pid: number, spawned: number, signal?: AbortSignal): Promise<boolean> {
  let current = pid;
  const seen = new Set<number>();
  while (current > 0 && seen.size < 64) {
    if (signal?.aborted) return false;
    if (current === spawned) return true;
    if (seen.has(current)) return false;
    seen.add(current);
    const ppid = await readParentPidAsync(current, signal);
    if (ppid === null) return false;
    current = ppid;
  }
  return false;
}

async function peerUsesOpencodeAsync(pid: number, opencodeBin: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const result = await runBoundedCommandAsync(
      "/usr/sbin/lsof",
      ["-nP", "-p", String(pid), "-a", "-d", "txt", "-F", "n"],
      2000,
      signal,
    );
    if (signal?.aborted || result.status !== 0) return false;
    let exe: string | undefined;
    for (const line of result.stdout.split(/\r?\n/)) {
      if (line.startsWith("n/")) {
        exe = line.slice(1);
        break;
      }
    }
    if (exe === undefined) return false;
    return realpathSync(exe) === realpathSync(opencodeBin);
  } catch {
    return false;
  }
}

/** Verify asynchronously that the loopback listener on `port` belongs to `serverPid` (or same-executable descendant). */
async function defaultVerifyStandaloneListener(
  port: number,
  serverPid: number,
  canonicalBin: string,
  signal?: AbortSignal,
): Promise<boolean> {
  let listenerPid = await findListenerPidAsync(port, signal);
  if (listenerPid === null && !signal?.aborted) {
    await cancellableDelay(10, signal);
    listenerPid = await findListenerPidAsync(port, signal);
  }
  if (signal?.aborted || listenerPid === null) return false;
  if (!(await isDescendantOrSelfAsync(listenerPid, serverPid, signal))) return false;
  return peerUsesOpencodeAsync(listenerPid, canonicalBin, signal);
}

function looksLikeBindCollision(stderrTail: string): boolean {
  return /EADDRINUSE|address already in use|Is port \d+ in use|Failed to start server/i.test(stderrTail);
}

/**
 * Start a Seatbelt-sandboxed `opencode serve --stdio --hostname 127.0.0.1 --port <port>`
 * pinned to a single pre-allocated loopback port so Seatbelt never needs `localhost:*`.
 * Continuously drains stderr/stdout, caps readiness line bytes, verifies listener
 * ownership, and supports coordinated cancellation and post-readiness exit supervision.
 */
async function startSandboxedStandaloneServer(opts: {
  bin: string;
  canonicalBin: string;
  port: number;
  cwd: string;
  env: Record<string, string>;
  seatbeltProfile: string;
  signal: AbortSignal;
  readinessTimeoutMs: number;
  shutdownGraceMs: number;
  verifyListener: (
    port: number,
    serverPid: number,
    canonicalBin: string,
    signal?: AbortSignal,
  ) => boolean | Promise<boolean>;
  onSpawn: (pid: number) => void;
}): Promise<SandboxedStandaloneServer> {
  if (opts.signal.aborted) {
    throw new PrivateGatewayLaunchError(
      "private_gateway_cancelled",
      "private gateway launch cancelled before standalone server start",
    );
  }

  const child = spawn(
    "/usr/bin/sandbox-exec",
    [
      "-f",
      "/dev/fd/3",
      opts.bin,
      "serve",
      "--stdio",
      "--hostname",
      "127.0.0.1",
      "--port",
      String(opts.port),
    ],
    {
      stdio: ["pipe", "pipe", "pipe", "pipe"],
      cwd: opts.cwd,
      env: opts.env,
    },
  );
  const fd3 = child.stdio[3] as Writable | undefined;
  if (fd3) {
    fd3.once("error", () => {
      // Seatbelt profile write failure surfaces via child exit/error below.
    });
    fd3.end(opts.seatbeltProfile);
  }
  if (child.pid !== undefined) opts.onSpawn(child.pid);

  let exited = false;
  let closed = false;
  let stopping = false;
  let ready = false;
  let notifiedUnexpectedExit = false;
  const unexpectedExitListeners = new Set<() => void>();

  const notifyUnexpectedExit = () => {
    if (!ready || stopping || notifiedUnexpectedExit) return;
    notifiedUnexpectedExit = true;
    for (const listener of unexpectedExitListeners) {
      try { listener(); } catch { /* ignore */ }
    }
  };

  child.once("exit", () => {
    exited = true;
    notifyUnexpectedExit();
  });
  child.once("close", () => {
    exited = true;
    closed = true;
    notifyUnexpectedExit();
  });
  child.once("error", () => {
    notifyUnexpectedExit();
  });

  // Continuously drain server stderr into a bounded tail buffer so OS pipe buffers never stall.
  let stderrTail = "";
  const stderrDecoder = new TextDecoder("utf-8");
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrTail += stderrDecoder.decode(chunk, { stream: true });
    if (stderrTail.length > MAX_SERVER_STDERR_BYTES) {
      stderrTail = stderrTail.slice(stderrTail.length - MAX_SERVER_STDERR_BYTES);
    }
  });

  const stop = async (): Promise<void> => {
    stopping = true;
    await terminateChildBounded(child, () => closed, opts.shutdownGraceMs);
  };

  const expectedUrl = `http://127.0.0.1:${opts.port}`;
  type StartupFailureKind = "cancelled" | "spawn" | "timeout" | "oversized" | "exited" | "invalid" | "mismatch";
  const failureState: { kind: StartupFailureKind | null } = { kind: null };

  // Single startup AbortController that stays active across stdout readiness AND listener verification.
  const startupAbort = new AbortController();
  const onParentAbort = () => {
    if (!failureState.kind) failureState.kind = "cancelled";
    if (!startupAbort.signal.aborted) startupAbort.abort();
  };
  opts.signal.addEventListener("abort", onParentAbort, { once: true });
  const startupTimer = setTimeout(() => {
    if (!failureState.kind) failureState.kind = "timeout";
    if (!startupAbort.signal.aborted) startupAbort.abort();
  }, opts.readinessTimeoutMs);

  try {
    const readyLine = await new Promise<string>((resolveReady, rejectReady) => {
      let stdoutBuf = "";
      let stdoutBytes = 0;
      let settled = false;
      let exitDrainTimer: ReturnType<typeof setTimeout> | undefined;

      const onStartupAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectReady(new Error("standalone server startup aborted"));
      };

      const onSpawnError = () => {
        if (settled) return;
        settled = true;
        failureState.kind = "spawn";
        cleanup();
        rejectReady(new Error("standalone server spawn failed"));
      };

      const onEarlyClose = () => {
        if (settled) return;
        settled = true;
        failureState.kind = "exited";
        cleanup();
        rejectReady(new Error("standalone server exited before readiness"));
      };

      const onEarlyExit = () => {
        if (settled) return;
        // Allow brief bounded stderr drain before classifying bind failure, even if a grandchild holds stdout open.
        exitDrainTimer = setTimeout(onEarlyClose, 250);
      };

      const cleanup = () => {
        if (exitDrainTimer) clearTimeout(exitDrainTimer);
        startupAbort.signal.removeEventListener("abort", onStartupAbort);
        child.removeListener("error", onSpawnError);
        child.removeListener("close", onEarlyClose);
        child.removeListener("exit", onEarlyExit);
      };

      if (startupAbort.signal.aborted) {
        onStartupAbort();
        return;
      }
      startupAbort.signal.addEventListener("abort", onStartupAbort, { once: true });
      child.once("error", onSpawnError);
      child.once("close", onEarlyClose);
      child.once("exit", onEarlyExit);

      // Keep draining stdout after readiness so subsequent server logs never stall the pipe.
      child.stdout?.on("data", (chunk: Buffer) => {
        if (settled) return;
        stdoutBytes += chunk.length;
        stdoutBuf += chunk.toString("utf8");
        const nl = stdoutBuf.indexOf("\n");
        if (nl !== -1) {
          const line = stdoutBuf.slice(0, nl);
          if (Buffer.byteLength(line, "utf8") > MAX_READINESS_LINE_BYTES) {
            settled = true;
            failureState.kind = "oversized";
            cleanup();
            rejectReady(new Error("standalone server readiness line exceeded limit"));
            return;
          }
          settled = true;
          cleanup();
          resolveReady(line.trim());
          return;
        }
        if (stdoutBytes > MAX_READINESS_LINE_BYTES) {
          settled = true;
          failureState.kind = "oversized";
          cleanup();
          rejectReady(new Error("standalone server readiness output exceeded limit"));
        }
      });
    });

    let parsed: { url?: unknown };
    try {
      parsed = JSON.parse(readyLine) as { url?: unknown };
    } catch {
      failureState.kind = "invalid";
      throw new Error("standalone server emitted non-JSON readiness");
    }
    if (parsed.url !== expectedUrl) {
      failureState.kind = "invalid";
      throw new Error("standalone server reported unexpected url");
    }
    if (child.pid === undefined) {
      failureState.kind = "spawn";
      throw new Error("standalone server missing pid");
    }

    const ownerOk = await new Promise<boolean>((resolveOwner, rejectOwner) => {
      if (startupAbort.signal.aborted) {
        rejectOwner(new Error("standalone server verification aborted"));
        return;
      }
      const onVerifyAbort = () => rejectOwner(new Error("standalone server verification aborted"));
      startupAbort.signal.addEventListener("abort", onVerifyAbort, { once: true });
      Promise.resolve(opts.verifyListener(opts.port, child.pid as number, opts.canonicalBin, startupAbort.signal))
        .then((ok) => {
          startupAbort.signal.removeEventListener("abort", onVerifyAbort);
          if (startupAbort.signal.aborted) {
            rejectOwner(new Error("standalone server verification aborted"));
            return;
          }
          resolveOwner(ok === true);
        })
        .catch((err) => {
          startupAbort.signal.removeEventListener("abort", onVerifyAbort);
          rejectOwner(err);
        });
    });
    if (!ownerOk) {
      failureState.kind = "mismatch";
      throw new Error("standalone server listener ownership mismatch");
    }
    if (exited || closed) {
      failureState.kind = "exited";
      throw new Error("standalone server exited during verification");
    }

    clearTimeout(startupTimer);
    opts.signal.removeEventListener("abort", onParentAbort);
    ready = true;
    return {
      url: expectedUrl,
      pid: child.pid,
      stop,
      onUnexpectedExit(listener: () => void): () => void {
        unexpectedExitListeners.add(listener);
        if ((exited || closed) && !stopping) {
          try { listener(); } catch { /* ignore */ }
        }
        return () => { unexpectedExitListeners.delete(listener); };
      },
    };
  } catch {
    clearTimeout(startupTimer);
    opts.signal.removeEventListener("abort", onParentAbort);
    await stop();
    if (failureState.kind === "cancelled" || opts.signal.aborted) {
      throw new PrivateGatewayLaunchError(
        "private_gateway_cancelled",
        "private gateway launch cancelled before client start",
      );
    }
    if (failureState.kind === "spawn") {
      throw new PrivateGatewayLaunchError(
        "LAUNCH_SPAWN_FAILED",
        "failed to spawn private gateway standalone server executable",
      );
    }
    if (failureState.kind === "timeout") {
      throw new PrivateGatewayLaunchError(
        "private_gateway_startup_timeout",
        "private gateway standalone server timed out before readiness",
      );
    }
    if (failureState.kind === "mismatch") {
      throw new PrivateGatewayLaunchError(
        "private_gateway_listener_mismatch",
        "private gateway standalone server listener ownership check failed",
      );
    }
    if (failureState.kind === "exited" && looksLikeBindCollision(stderrTail)) {
      throw new PrivateGatewayLaunchError(
        "private_gateway_bind_failed",
        "private gateway standalone server failed to bind loopback port",
      );
    }
    throw new PrivateGatewayLaunchError(
      "private_gateway_unsupported_executable",
      "private gateway executable does not support required serve --stdio readiness protocol",
    );
  }
}

/** Collect plaintext and Base64 HTTP Basic auth encodings for a credential value. */
function collectBasicAuthNeedles(secret: string, usernames: readonly string[] = ["opencode", ""]): string[] {
  if (secret.length === 0) return [];
  const out = new Set<string>([secret]);
  out.add(Buffer.from(secret, "utf8").toString("base64"));
  for (const user of usernames) {
    out.add(Buffer.from(`${user}:${secret}`, "utf8").toString("base64"));
  }
  return [...out];
}

/** Collect all secret literals (longest first) that must never reach child traffic or output. */
function collectSecretNeedles(baseUrl: string, apiKey: string, localNonce: string, ...extras: string[]): string[] {
  const raw = new Set<string>();
  const add = (value: string | undefined): void => {
    if (typeof value === "string" && value.length > 0) raw.add(value);
  };
  add(apiKey);
  add(apiKey.trim());
  for (const needle of collectBasicAuthNeedles(apiKey.trim())) add(needle);
  try {
    add(encodeURIComponent(apiKey));
  } catch {
    // ignore encoding edge cases
  }
  const trimmedUrl = baseUrl.trim();
  add(trimmedUrl);
  add(trimmedUrl.replace(/\/+$/, ""));
  try {
    const parsed = new URL(trimmedUrl);
    if (parsed.origin && parsed.origin !== "null") add(parsed.origin);
    if (parsed.username) add(parsed.username);
    if (parsed.password) {
      add(parsed.password);
      for (const needle of collectBasicAuthNeedles(parsed.password, [parsed.username, ""])) add(needle);
    }
  } catch {
    // ignore invalid URL
  }
  add(localNonce);
  for (const extra of extras) {
    for (const needle of collectBasicAuthNeedles(extra)) add(needle);
  }
  return [...raw].sort((a, b) => b.length - a.length);
}

/** Replace every secret needle in `text` with `[REDACTED]`. */
function redactSecrets(text: string, needles: string[]): string {
  if (text.length === 0 || needles.length === 0) return text;
  let out = text;
  for (const needle of needles) {
    if (out.includes(needle)) out = out.split(needle).join(REDACTED_MARKER);
  }
  return out;
}

/** Longest suffix of `text` that is a proper prefix of any needle (for chunk-boundary safety). */
function pendingSecretPrefixLength(text: string, needles: string[]): number {
  let maxKeep = 0;
  for (const needle of needles) {
    const limit = Math.min(text.length, needle.length - 1);
    for (let len = limit; len > maxKeep; len--) {
      if (text.endsWith(needle.slice(0, len))) {
        maxKeep = len;
        break;
      }
    }
  }
  return maxKeep;
}

/**
 * Chunk-boundary-safe streaming secret redactor. Flushes immediately whenever
 * the trailing text cannot be a prefix of any secret (zero SSE latency in the
 * common case), while holding back partial secret prefixes across chunks.
 */
function createSecretRedactor(needles: string[]): {
  push: (chunk: string) => string;
  flush: () => string;
} {
  let pending = "";
  return {
    push(chunk: string): string {
      const combined = redactSecrets(pending + chunk, needles);
      const keep = pendingSecretPrefixLength(combined, needles);
      if (keep === 0) {
        pending = "";
        return combined;
      }
      pending = combined.slice(combined.length - keep);
      return combined.slice(0, combined.length - keep);
    },
    flush(): string {
      const remaining = redactSecrets(pending, needles);
      pending = "";
      return remaining;
    },
  };
}

/** Synchronously pause for `ms` milliseconds (no async sleep-and-lose-the-stack). */
function synchronousPause(ms: number): void {
  const buffer = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buffer, 0, 0, ms);
}

/** Parse `lsof -F pn` output: PIDs whose exact TCP connection name matches the expected pair. */
function parseLsofPeerPids(text: string, clientPort: number, proxyPort: number): Set<number> {
  const target = `127.0.0.1:${clientPort}->127.0.0.1:${proxyPort}`;
  const matches = new Set<number>();
  let currentPid: number | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("p")) {
      const pid = Number(line.slice(1).trim());
      currentPid = Number.isInteger(pid) && pid > 0 ? pid : undefined;
    } else if (line.startsWith("n") && currentPid !== undefined && currentPid !== process.pid) {
      if (line.slice(1) === target) matches.add(currentPid);
    }
  }
  return matches;
}

function findPeerPid(clientPort: number, proxyPort: number): number | null {
  const result = spawnSync(
    "/usr/sbin/lsof",
    ["-nP", "-a", `-iTCP:${clientPort}`, "-sTCP:ESTABLISHED", "-F", "pn"],
    { encoding: "utf8" },
  );
  const matches = parseLsofPeerPids(result.stdout ?? "", clientPort, proxyPort);
  if (matches.size !== 1) return null;
  const [pid] = [...matches];
  return pid;
}

/** Read the parent PID for `pid` via `/bin/ps`. Null when unknown. */
function readParentPid(pid: number): number | null {
  try {
    const result = spawnSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" });
    if (result.status !== 0) return null;
    const text = (result.stdout ?? "").trim();
    if (text.length === 0) return null;
    const ppid = Number(text);
    return Number.isInteger(ppid) && ppid > 0 ? ppid : null;
  } catch {
    return null;
  }
}

/** Is `pid` the spawned child or one of its descendants? */
function isDescendantOrSelf(pid: number, spawned: number): boolean {
  let current = pid;
  const seen = new Set<number>();
  while (current > 0 && seen.size < 64) {
    if (current === spawned) return true;
    if (seen.has(current)) return false;
    seen.add(current);
    const ppid = readParentPid(current);
    if (ppid === null) return false;
    current = ppid;
  }
  return false;
}

/** Resolve the real executable path the peer process is running and compare it to `opencodeBin`. */
function peerUsesOpencode(pid: number, opencodeBin: string): boolean {
  try {
    const result = spawnSync(
      "/usr/sbin/lsof",
      ["-nP", "-p", String(pid), "-a", "-d", "txt", "-F", "n"],
      { encoding: "utf8" },
    );
    if (result.status !== 0) return false;
    let exe: string | undefined;
    for (const line of (result.stdout ?? "").split(/\r?\n/)) {
      if (line.startsWith("n/")) {
        exe = line.slice(1);
        break;
      }
    }
    if (exe === undefined) return false;
    return realpathSync(exe) === realpathSync(opencodeBin);
  } catch {
    return false;
  }
}

/**
 * Default peer-PID resolver. A per-launch closure that pins the first valid
 * peer PID it sees; any subsequent different peer PID is refused. Uses
 * synchronous lsof/ps lookups and retries exactly once (10ms pause) when the
 * connection is not yet visible. Never reads file contents other than via
 * realpath for the executable-comparison check.
 */
export function defaultResolvePeerPid(opencodeBin: string): PeerPidResolver {
  let pinnedPeerPid: number | undefined;
  return (clientPort, proxyPort, spawnedPid) => {
    let peerPid = findPeerPid(clientPort, proxyPort);
    if (peerPid === null) {
      synchronousPause(10);
      peerPid = findPeerPid(clientPort, proxyPort);
    }
    if (peerPid === null) return false;
    if (!isDescendantOrSelf(peerPid, spawnedPid)) return false;
    if (!peerUsesOpencode(peerPid, opencodeBin)) return false;
    if (pinnedPeerPid === undefined) {
      pinnedPeerPid = peerPid;
      return true;
    }
    return pinnedPeerPid === peerPid;
  };
}

/* ----------------------------------------------------------------------- */
/* HTTP proxy                                                              */
/* ----------------------------------------------------------------------- */

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        rejectPromise(new Error("request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => rejectPromise(new Error("request body read failed")));
  });
}

function tokenMatches(header: string | undefined, expected: string): boolean {
  if (typeof header !== "string" || typeof expected !== "string") return false;
  const actual = Buffer.from(header);
  const wanted = Buffer.from(expected);
  if (actual.length !== wanted.length) return false;
  try {
    return timingSafeEqual(actual, wanted);
  } catch {
    return false;
  }
}

function writePlain(res: ServerResponse, status: number): void {
  try {
    res.writeHead(status, { "content-type": "text/plain" }).end();
  } catch {
    // Response already committed — nothing safe left to do.
  }
}

async function handleProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: ProxyContext,
): Promise<void> {
  const remoteAddress = req.socket.remoteAddress ?? "";
  if (!["127.0.0.1", "::ffff:127.0.0.1"].includes(remoteAddress)) {
    writePlain(res, 403);
    return;
  }
  if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
    writePlain(res, 403);
    return;
  }

  const expectedAuth = `Bearer ${ctx.localNonce}`;
  if (!tokenMatches(req.headers.authorization, expectedAuth)) {
    writePlain(res, 403);
    return;
  }

  const spawned = ctx.spawnedPid;
  if (spawned === undefined || ctx.peerCheck === undefined) {
    writePlain(res, 403);
    return;
  }
  const clientPort = req.socket.remotePort;
  if (clientPort === undefined) {
    writePlain(res, 403);
    return;
  }
  let peerOk: boolean;
  try {
    peerOk = await ctx.peerCheck(clientPort, ctx.proxyPort, spawned) === true;
  } catch {
    peerOk = false;
  }
  if (!peerOk) {
    // Do not unlink the nonce on 403 — the child may retry.
    writePlain(res, 403);
    return;
  }

  let rawBody: string;
  try {
    rawBody = await readRequestBody(req, 8 * 1024 * 1024);
  } catch {
    writePlain(res, 400);
    return;
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    writePlain(res, 400);
    return;
  }
  const model = (body as Record<string, unknown> | null)?.model;
  if (model !== ctx.alias) {
    writePlain(res, 403);
    return;
  }

  // One-shot: unlink the nonce before the upstream request is made.
  try {
    unlinkSync(ctx.noncePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const fetchImpl = ctx.fetchImpl ?? fetch;
  const upstreamAbort = new AbortController();
  const onDownstreamClose = () => {
    if (!res.writableEnded) upstreamAbort.abort();
  };
  res.once("close", onDownstreamClose);

  let upstream: Response;
  try {
    upstream = await fetchImpl(`${ctx.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: req.headers.accept ?? "text/event-stream",
        Authorization: `Bearer ${ctx.apiKey}`,
      },
      body: rawBody,
      signal: upstreamAbort.signal,
    });
  } catch {
    res.removeListener("close", onDownstreamClose);
    // Upstream unreachable — respond generically without leaking URL or key.
    if (!res.headersSent) writePlain(res, 502);
    res.end();
    return;
  }

/** Map an upstream Content-Type header to a canonical safe media type without parameters. */
function canonicalProxyMediaType(rawHeader: string | null): string {
  const mediaType = (rawHeader ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  switch (mediaType) {
    case "text/event-stream":
      return "text/event-stream";
    case "application/x-ndjson":
    case "application/ndjson":
      return "application/x-ndjson";
    case "text/plain":
      return "text/plain";
    case "application/json":
    case "application/problem+json":
    default:
      return "application/json";
  }
}

  const status = upstream.status;
  if (status < 200 || status >= 300) {
    // Keep downstream-close abort propagation active while draining/cancelling
    // the non-2xx upstream body, then replace it with a generic safe JSON error.
    try {
      try { await upstream.body?.cancel(); } catch { /* ignore */ }
      if (!res.destroyed && !res.writableEnded) {
        const safeStatus = status >= 400 && status <= 599 ? status : 502;
        res.writeHead(safeStatus, { "content-type": "application/json" }).end(
          JSON.stringify({
            error: {
              message: `upstream gateway error (status ${safeStatus})`,
              type: "upstream_error",
            },
          }),
        );
      }
    } catch {
      try { res.destroy(); } catch { /* ignore */ }
    } finally {
      res.removeListener("close", onDownstreamClose);
    }
    return;
  }

  const contentType = canonicalProxyMediaType(upstream.headers.get("content-type"));
  const decoder = new StringDecoder("utf8");
  const redactor = createSecretRedactor(ctx.secretNeedles);
  try {
    res.writeHead(status, {
      "content-type": contentType,
      ...(contentType === "text/event-stream" ? { "cache-control": "no-cache" } : {}),
    });
    if (upstream.body) {
      type UpstreamWebStream = Parameters<typeof Readable.fromWeb>[0];
      const nodeStream = Readable.fromWeb(upstream.body as UpstreamWebStream);
      const onAbortStream = () => { nodeStream.destroy(); };
      upstreamAbort.signal.addEventListener("abort", onAbortStream, { once: true });
      try {
        await new Promise<void>((resolvePipe, rejectPipe) => {
          nodeStream.once("error", () => rejectPipe(new Error("upstream body stream failed")));
          nodeStream.once("close", () => resolvePipe());
          nodeStream.once("end", () => resolvePipe());
          nodeStream.on("data", (chunk: Buffer) => {
            if (res.destroyed || res.writableEnded) return;
            const scrubbed = redactor.push(decoder.write(chunk));
            if (scrubbed.length > 0 && !res.write(scrubbed)) {
              nodeStream.pause();
              res.once("drain", () => {
                if (!nodeStream.destroyed) nodeStream.resume();
              });
            }
          });
        });
      } finally {
        upstreamAbort.signal.removeEventListener("abort", onAbortStream);
      }
      if (!res.destroyed && !res.writableEnded) {
        const tail = redactor.push(decoder.end()) + redactor.flush();
        if (tail.length > 0) res.write(tail);
      }
    }
    if (!res.destroyed && !res.writableEnded) res.end();
  } catch {
    try { res.destroy(); } catch { /* ignore */ }
  } finally {
    res.removeListener("close", onDownstreamClose);
  }
}

/* ----------------------------------------------------------------------- */
/* Launch                                                                  */
/* ----------------------------------------------------------------------- */

interface ChildOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Reject router-owned transport flags in caller passthrough args before `--`. */
function validatePrivateGatewayPassthroughArgs(args: readonly string[] | undefined): void {
  if (!args) return;
  for (const arg of args) {
    if (arg === "--") break;
    if (
      arg === "--standalone" ||
      arg === "--server" ||
      arg.startsWith("--standalone=") ||
      arg.startsWith("--server=")
    ) {
      const flagName = arg.startsWith("--server") ? "--server" : "--standalone";
      throw new PrivateGatewayLaunchError(
        "private_gateway_invalid_args",
        `conflicting private-gateway transport argument (${flagName}) is managed by llm-router-axi`,
      );
    }
  }
}

/**
 * Validate, lease, verify, proxy, and spawn one private-gateway child.
 * The slot lease, HTTP proxy, and tmp tree are always released in the finally.
 */
export async function launchPrivateGateway(opts: LaunchPrivateGatewayOptions): Promise<LaunchPrivateGatewayResult> {
  const config = opts.config;

  // Step 0 — reject conflicting passthrough transport flags before any credential/slot work.
  validatePrivateGatewayPassthroughArgs(opts.args);

  // Step A — strict credential validation (redacted failures).
  const creds = loadPrivateGatewayCredentials(config);
  if (!creds.ok) throw new PrivateGatewayLaunchError(creds.code, creds.reason);

  // Step A.5 — fail closed before leasing/proxying when real execution lacks containment.
  if (!opts.runChild && !canApplySeatbelt()) {
    throw new PrivateGatewayLaunchError(
      "private_gateway_isolation_unavailable",
      "private gateway child isolation requires macOS Seatbelt (/usr/bin/sandbox-exec); refusing to launch unsandboxed",
    );
  }

  // Step A.6 — validate workspace and --allow-rw grant bounds before leasing.
  const rawEnvFile = config.envFile;
  const expandedEnvFile = rawEnvFile.startsWith("~/") ? join(homedir(), rawEnvFile.slice(2)) : rawEnvFile;
  const secretDir = dirname(resolve(expandedEnvFile));
  const cwd = resolve(opts.cwd ?? process.cwd());
  const homeRoots = [...new Set(resolveHomeRoots().flatMap((r) => expandPaths(r)))];
  validateWorkspaceGrant(cwd, "cwd", homeRoots, [secretDir], true);
  for (const rw of opts.allowRw ?? []) {
    validateWorkspaceGrant(rw, "--allow-rw", homeRoots, [secretDir], true);
  }

  // Step B — concurrency lease (keyed by authoritative backend identity, hard max 2).
  const slotOpts = {
    ...(opts.stateFile ? { stateFile: opts.stateFile } : {}),
    ...(opts.gateways ? { gateways: opts.gateways } : {}),
    config,
    baseUrl: creds.baseUrl,
  };
  let slot;
  try {
    slot = acquirePrivateGatewaySlot(opts.gatewayName, config, slotOpts);
  } catch {
    throw new PrivateGatewayLaunchError("private_gateway_unavailable", "private gateway slot state is unavailable");
  }
  if (!slot.ok) throw new PrivateGatewayLaunchError(slot.code, slot.reason);

  const slotLeaseId = slot.leaseId;
  let tmpDir: string | undefined;
  let proxy: Server | undefined;
  let proxyListening = false;
  let standaloneServer: SandboxedStandaloneServer | undefined;
  let detachUnexpectedServerExit: (() => void) | undefined;
  let serverExitedUnexpectedly = false;
  let secretNeedles = collectSecretNeedles(creds.baseUrl, creds.apiKey, "");
  let runState: {
    proxyPort: number;
    activeSlotsDuringRun: number;
    child: ChildOutcome;
  } | undefined;

  // Shared cancellation lifecycle across readiness, client execution, and OS signals.
  const launchAbort = new AbortController();
  const abortLaunch = () => {
    if (!launchAbort.signal.aborted) launchAbort.abort();
  };
  const onExternalAbort = () => abortLaunch();
  if (opts.signal) {
    if (opts.signal.aborted) abortLaunch();
    else opts.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const onProcessSignal = () => abortLaunch();
  process.on("SIGTERM", onProcessSignal);
  process.on("SIGINT", onProcessSignal);
  const executionTimer =
    typeof opts.executionTimeoutMs === "number" && opts.executionTimeoutMs > 0
      ? setTimeout(abortLaunch, opts.executionTimeoutMs)
      : undefined;

  let cleanupError: unknown;
  const postRunWarnings: string[] = [];
  const addPostRunWarning = (warning: string): void => {
    if (!postRunWarnings.includes(warning)) postRunWarnings.push(warning);
  };
  try {
    // Step C — verify the exact credential snapshot the proxy will use (cancellable via launchAbort).
    if (launchAbort.signal.aborted) {
      throw new PrivateGatewayLaunchError(
        "private_gateway_cancelled",
        "private gateway launch cancelled before client start",
      );
    }
    const check = await verifyPrivateGatewayModel(
      config,
      opts.fetchImpl,
      {
        baseUrl: creds.baseUrl,
        apiKey: creds.apiKey,
      },
      launchAbort.signal,
    );
    if (launchAbort.signal.aborted) {
      throw new PrivateGatewayLaunchError(
        "private_gateway_cancelled",
        "private gateway launch cancelled before client start",
      );
    }
    if (!check.ok) throw new PrivateGatewayLaunchError(check.code, check.reason);

    // Step D — isolated tree + one-shot nonce.
    tmpDir = mkdtempSync(join(tmpdir(), "llm-router-pg-"));
    chmodSync(tmpDir, 0o700);
    mkdirSync(join(tmpDir, "home"));
    const childTmpDir = join(tmpDir, "tmp");
    mkdirSync(childTmpDir);
    for (const sub of ["cfg", "data", "cache", "state"]) {
      mkdirSync(join(tmpDir, "xdg", sub), { recursive: true });
    }
    const noncePath = join(tmpDir, "nonce.key");
    const localNonce = randomBytes(32).toString("hex");
    secretNeedles = collectSecretNeedles(creds.baseUrl, creds.apiKey, localNonce);
    writeFileSync(noncePath, localNonce, { mode: 0o600 });
    chmodSync(noncePath, 0o600);

    // Step E — loopback-only proxy.
    const proxyCtx: ProxyContext = {
      alias: config.alias,
      noncePath,
      localNonce,
      spawnedPid: undefined,
      peerCheck: undefined,
      proxyPort: 0,
      baseUrl: creds.baseUrl,
      apiKey: creds.apiKey,
      secretNeedles,
      fetchImpl: opts.fetchImpl,
    };
    proxy = createServer((req, res) => {
      handleProxyRequest(req, res, proxyCtx).catch(() => {
        try { writePlain(res, 500); } catch { /* ignore */ }
      });
    });
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error) => rejectListen(error);
      proxy!.once("error", onError);
      proxy!.listen(0, "127.0.0.1", () => {
        proxy!.removeListener("error", onError);
        proxyListening = true;
        resolveListen();
      });
    });
    const address = proxy.address();
    if (!address || typeof address === "string") {
      throw new PrivateGatewayLaunchError("private_gateway_unavailable", "proxy did not report a port");
    }
    const resolvedPort = (address as AddressInfo).port;
    proxyCtx.proxyPort = resolvedPort;

    // Step F — launch.
    const providerId = opts.provider ?? opts.gatewayName;
    const opencodeBin = opts.opencodeBin ?? process.env.LLM_ROUTER_OPENCODE_BIN ?? resolveDefaultOpencodeBin();

    const spec = buildPrivateGatewayLaunchSpec(providerId, config, {
      proxyPort: resolvedPort,
      nonceFilePath: noncePath,
      cwd,
    });

    const permission: Record<string, string> = {
      "*": "deny",
      read: "allow",
      edit: "allow",
      write: "allow",
      glob: "allow",
      grep: "allow",
      bash: "allow",
      shell: "allow",
      execute: "deny",
      webfetch: "deny",
      websearch: "deny",
      codesearch: "deny",
      external_directory: "deny",
      task: "deny",
      question: "deny",
      todowrite: "deny",
      opencode_worktree_remove: "deny",
    };

    const opencodeConfig = {
      $schema: "https://opencode.ai/config.json",
      autoupdate: false,
      ...spec.config,
      permission,
      provider: {
        ...spec.config.provider,
        [providerId]: {
          ...spec.config.provider[providerId],
          npm: "@ai-sdk/openai-compatible",
          models: {
            [config.alias]: {
              name: config.alias,
              tool_call: true,
              reasoning: true,
            },
          },
        },
      },
    };

    const cfgPath = join(tmpDir, "opencode.json");
    writeFileSync(cfgPath, `${JSON.stringify(opencodeConfig, null, 2)}\n`, { mode: 0o600 });
    chmodSync(cfgPath, 0o600);

    const childEnv: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: join(tmpDir, "home"),
      OPENCODE_TEST_HOME: join(tmpDir, "home"),
      XDG_CONFIG_HOME: join(tmpDir, "xdg", "cfg"),
      XDG_DATA_HOME: join(tmpDir, "xdg", "data"),
      XDG_CACHE_HOME: join(tmpDir, "xdg", "cache"),
      XDG_STATE_HOME: join(tmpDir, "xdg", "state"),
      TMPDIR: childTmpDir,
      OPENCODE_CONFIG: cfgPath,
      ...spec.env,
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_FREE_MODELS: "1",
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_CHANNEL_DB: "1",
    };

    const resolvedOpencodeBin = resolveExecutableTarget(opencodeBin, cwd, childEnv);
    const effectiveOpencodeBin = resolvedOpencodeBin ?? opencodeBin;
    const executableClass = resolvedOpencodeBin !== null ? classifyExecutable(resolvedOpencodeBin) : null;
    const standaloneMode = opts.standaloneServerMode ?? "auto";
    const usePinnedStandaloneServer =
      !opts.runChild &&
      resolvedOpencodeBin !== null &&
      (standaloneMode === "pinned" || (standaloneMode === "auto" && executableClass?.kind === "native"));

    const shutdownGraceMs = opts.shutdownGraceMs ?? 2000;
    const readinessTimeoutMs = opts.readinessTimeoutMs ?? 15_000;
    proxyCtx.peerCheck = opts.resolvePeerPid ?? defaultResolvePeerPid(effectiveOpencodeBin);

    let seatbeltProfile: string;
    let childArgs: string[];
    let onChildSpawn: (pid: number) => void;

    if (usePinnedStandaloneServer && executableClass !== null) {
      const standalonePassword = randomBytes(24).toString("base64url");
      secretNeedles = collectSecretNeedles(creds.baseUrl, creds.apiKey, localNonce, standalonePassword);
      proxyCtx.secretNeedles = secretNeedles;
      childEnv.OPENCODE_PASSWORD = standalonePassword;

      const allocatePort = opts.allocateStandalonePort ?? allocateLoopbackPort;
      const verifyListener = opts.verifyStandaloneListener ?? defaultVerifyStandaloneListener;

      let startedServer: SandboxedStandaloneServer | undefined;
      let startedProfile = "";
      let lastError: unknown;
      for (let attempt = 0; attempt < MAX_STANDALONE_BIND_ATTEMPTS; attempt += 1) {
        if (launchAbort.signal.aborted) {
          throw new PrivateGatewayLaunchError(
            "private_gateway_cancelled",
            "private gateway launch cancelled before client start",
          );
        }
        const candidatePort = await new Promise<number>((resolvePort, rejectPort) => {
          if (launchAbort.signal.aborted) {
            rejectPort(
              new PrivateGatewayLaunchError(
                "private_gateway_cancelled",
                "private gateway launch cancelled before client start",
              ),
            );
            return;
          }
          const allocTimer = setTimeout(() => {
            launchAbort.signal.removeEventListener("abort", onAllocAbort);
            rejectPort(
              new PrivateGatewayLaunchError(
                "private_gateway_startup_timeout",
                "private gateway standalone port allocation timed out",
              ),
            );
          }, readinessTimeoutMs);
          const onAllocAbort = () => {
            clearTimeout(allocTimer);
            rejectPort(
              new PrivateGatewayLaunchError(
                "private_gateway_cancelled",
                "private gateway launch cancelled before client start",
              ),
            );
          };
          launchAbort.signal.addEventListener("abort", onAllocAbort, { once: true });
          allocatePort()
            .then((port) => {
              clearTimeout(allocTimer);
              launchAbort.signal.removeEventListener("abort", onAllocAbort);
              if (launchAbort.signal.aborted) {
                rejectPort(
                  new PrivateGatewayLaunchError(
                    "private_gateway_cancelled",
                    "private gateway launch cancelled before client start",
                  ),
                );
                return;
              }
              resolvePort(port);
            })
            .catch((err) => {
              clearTimeout(allocTimer);
              launchAbort.signal.removeEventListener("abort", onAllocAbort);
              rejectPort(err);
            });
        });
        const candidateProfile = buildSeatbeltProfile({
          opencodeBin: effectiveOpencodeBin,
          tmpDir,
          cwd,
          allowRw: opts.allowRw,
          proxyPort: resolvedPort,
          standalonePort: candidatePort,
          secretDirs: [secretDir],
        });
        try {
          startedServer = await startSandboxedStandaloneServer({
            bin: effectiveOpencodeBin,
            canonicalBin: executableClass.canonicalPath,
            port: candidatePort,
            cwd,
            env: childEnv,
            seatbeltProfile: candidateProfile,
            signal: launchAbort.signal,
            readinessTimeoutMs,
            shutdownGraceMs,
            verifyListener,
            onSpawn: (pid) => { proxyCtx.spawnedPid = pid; },
          });
          startedProfile = candidateProfile;
          break;
        } catch (err) {
          lastError = err;
          if (
            err instanceof PrivateGatewayLaunchError &&
            err.code === "private_gateway_bind_failed" &&
            attempt + 1 < MAX_STANDALONE_BIND_ATTEMPTS
          ) {
            continue;
          }
          throw err;
        }
      }
      if (!startedServer) {
        throw lastError ?? new PrivateGatewayLaunchError(
          "private_gateway_bind_failed",
          "private gateway standalone server failed to bind loopback port",
        );
      }
      standaloneServer = startedServer;
      seatbeltProfile = startedProfile;
      detachUnexpectedServerExit = standaloneServer.onUnexpectedExit(() => {
        serverExitedUnexpectedly = true;
        abortLaunch();
      });
      childArgs = ["run", "--server", standaloneServer.url, "-m", `${providerId}/${opts.model}`, ...(opts.args ?? [])];
      onChildSpawn = () => {
        // Proxy peer PID is pinned to the sandboxed standalone server process.
      };
    } else {
      seatbeltProfile = buildSeatbeltProfile({
        opencodeBin: effectiveOpencodeBin,
        tmpDir,
        cwd,
        allowRw: opts.allowRw,
        proxyPort: resolvedPort,
        secretDirs: [secretDir],
      });
      childArgs = ["run", "--standalone", "-m", `${providerId}/${opts.model}`, ...(opts.args ?? [])];
      onChildSpawn = (pid) => { proxyCtx.spawnedPid = pid; };
    }

    if (serverExitedUnexpectedly) {
      throw new PrivateGatewayLaunchError(
        "private_gateway_server_exited",
        "private gateway standalone server exited unexpectedly",
        { spawned: false },
      );
    }

    if (launchAbort.signal.aborted) {
      throw new PrivateGatewayLaunchError(
        "private_gateway_cancelled",
        "private gateway launch cancelled before client start",
      );
    }

    const child = await (opts.runChild ?? defaultLaunchRunner)(
      {
        bin: effectiveOpencodeBin,
        args: childArgs,
        cwd,
        env: childEnv,
        seatbeltProfile,
        signal: launchAbort.signal,
        shutdownGraceMs,
      },
      onChildSpawn,
    );

    if (serverExitedUnexpectedly) {
      throw new PrivateGatewayLaunchError(
        "private_gateway_server_exited",
        "private gateway standalone server exited unexpectedly",
        { spawned: child.spawned !== false },
      );
    }

    if (child.spawned === false) {
      throw new PrivateGatewayLaunchError(
        "LAUNCH_SPAWN_FAILED",
        "failed to spawn private gateway child executable",
      );
    }

    let activeSlotsDuringRun = -1;
    try {
      activeSlotsDuringRun = activePrivateGatewaySlots(opts.gatewayName, slotOpts);
    } catch {
      addPostRunWarning("private gateway slot state is unavailable");
    }
    runState = {
      proxyPort: resolvedPort,
      activeSlotsDuringRun,
      child: {
        exitCode: child.exitCode,
        stdout: redactSecrets(child.stdout, secretNeedles),
        stderr: redactSecrets(child.stderr, secretNeedles),
      },
    };
  } catch (error) {
    if (error instanceof PrivateGatewayLaunchError) {
      throw new PrivateGatewayLaunchError(error.code, redactSecrets(error.message, secretNeedles), {
        spawned: error.spawned,
      });
    }
    // Never leak raw OS/filesystem paths from unexpected errors.
    throw new PrivateGatewayLaunchError("private_gateway_unavailable", "private gateway launch failed");
  } finally {
    try {
      if (executionTimer) clearTimeout(executionTimer);
      if (detachUnexpectedServerExit) {
        try { detachUnexpectedServerExit(); } catch { /* ignore */ }
      }
      if (standaloneServer) {
        try {
          await standaloneServer.stop();
        } catch (error) {
          if (cleanupError === undefined) cleanupError = error;
        }
      }
      try {
        releasePrivateGatewaySlot(slotLeaseId, slotOpts);
      } catch (error) {
        cleanupError = error;
      }
      if (proxy && proxyListening) {
        try {
          proxy.closeAllConnections?.();
          await new Promise<void>((resolveClose) => {
            proxy!.close(() => resolveClose());
          });
        } catch (error) {
          if (cleanupError === undefined) cleanupError = error;
        }
      }
      if (tmpDir) {
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch (error) {
          if (cleanupError === undefined) cleanupError = error;
        }
      }
    } finally {
      if (opts.signal) opts.signal.removeEventListener("abort", onExternalAbort);
      process.removeListener("SIGTERM", onProcessSignal);
      process.removeListener("SIGINT", onProcessSignal);
    }
  }
  if (!runState) {
    // The try block either completed or threw through the finally. Reaching
    // here without a result is a programming error, not an expected path.
    throw new PrivateGatewayLaunchError("private_gateway_unavailable", "launch did not produce a result");
  }
  if (cleanupError !== undefined) {
    addPostRunWarning("private gateway cleanup failed");
  }

  let activeSlotsAfter = -1;
  try {
    activeSlotsAfter = activePrivateGatewaySlots(opts.gatewayName, slotOpts);
  } catch {
    addPostRunWarning("private gateway slot state is unavailable");
  }
  return {
    ok: runState.child.exitCode === 0,
    spawned: true,
    exitCode: runState.child.exitCode,
    leaseId: slotLeaseId,
    proxyPort: runState.proxyPort,
    activeSlotsDuringRun: runState.activeSlotsDuringRun,
    activeSlotsAfter,
    stdout: runState.child.stdout,
    stderr: runState.child.stderr,
    ...(postRunWarnings.length > 0 ? { cleanupWarning: postRunWarnings.join("; ") } : {}),
  };
}
