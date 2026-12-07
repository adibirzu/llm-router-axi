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
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Readable, type Writable } from "node:stream";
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

  constructor(code: string, message: string) {
    super(message);
    this.name = "PrivateGatewayLaunchError";
    this.code = code;
  }
}

export interface SpawnedLaunchRequest {
  bin: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  seatbeltProfile: string | null;
}

export type LaunchRunner = (
  req: SpawnedLaunchRequest,
  onSpawn: (pid: number) => void,
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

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
  stateFile?: string;
  fetchImpl?: typeof fetch;
  runChild?: LaunchRunner;
  resolvePeerPid?: PeerPidResolver;
}

export interface LaunchPrivateGatewayResult {
  ok: boolean;
  exitCode: number;
  leaseId: string;
  proxyPort: number;
  activeSlotsDuringRun: number;
  activeSlotsAfter: number;
  stdout: string;
  stderr: string;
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

/**
 * Build the Seatbelt profile applied to the child under macOS Seatbelt.
 * Never hardcodes an absolute home path — everything derives from
 * `homedir()` at call time.
 */
export function buildSeatbeltProfile(opts: BuildSeatbeltProfileOptions): string {
  const proxyPort = opts.proxyPort === undefined ? "*" : String(opts.proxyPort);
  const lines: string[] = [
    "(version 1)",
    "(allow default)",
    "(deny network-outbound)",
    "(allow network-outbound (local unix-socket))",
    "(allow network-outbound (remote unix-socket))",
    `(allow network-outbound (remote ip "localhost:${proxyPort}"))`,
  ];

  // Home roots that must never leak into the child: homedir() plus the
  // account home from userInfo(). Each root is expanded with realpath rules.
  const roots = resolveHomeRoots();
  const expandedRoots = roots.flatMap((r) => expandPaths(r));

  // Read-deny every home subpath that must never leak into the child.
  const homeSubpaths: string[][] = [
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
    ["orca", "workspaces"],
    ["dev"],
  ];
  for (const root of expandedRoots) {
    for (const parts of homeSubpaths) {
      lines.push(`(deny file-read* (subpath "${escapeSbplPath(join(root, ...parts))}"))`);
    }
  }

  // Broad write-deny on the home tree (expanded roots).
  for (const root of expandedRoots) {
    lines.push(`(deny file-write* (subpath "${escapeSbplPath(root)}"))`);
    lines.push(`(deny file-write* (subpath "${escapeSbplPath(join(root, "orca", "workspaces"))}"))`);
    lines.push(`(deny file-write* (subpath "${escapeSbplPath(join(root, "dev"))}"))`);
  }

  // Allowed paths and their read-metadata ancestor chain.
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
      current = dirname(current);
    }
  }

  for (const p of allowPaths) {
    for (const path of expandPaths(p)) {
      lines.push(`(allow file-read* (subpath "${escapeSbplPath(path)}"))`);
      lines.push(`(allow file-write* (subpath "${escapeSbplPath(path)}"))`);
    }
  }

  if (opts.opencodeBin) {
    for (const path of expandPaths(opts.opencodeBin)) {
      lines.push(`(allow file-read* (literal "${escapeSbplPath(path)}"))`);
    }
  }

  // Final hard deny for explicit secret dirs. Emitting these last is load-bearing:
  // Seatbelt last-match-wins, so an ancestor tmpDir/cwd/allowRw allow rule cannot
  // be turned into a bypass for these paths.
  for (const secretDir of opts.secretDirs ?? []) {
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

/**
 * Default child spawn. On darwin the child is ALWAYS launched through
 * `/usr/bin/sandbox-exec` with the supplied Seatbelt profile; no flag or env
 * var is ever added to disable Seatbelt. On non-darwin the child is spawned
 * directly. `onSpawn` fires immediately after the spawn attempt.
 */
export function defaultLaunchRunner(
  req: SpawnedLaunchRequest,
  onSpawn: (pid: number) => void,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise) => {
    let child;
    if (process.platform === "darwin") {
      child = spawn(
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
          // exit code via the close event below.
        });
        fd3.end(req.seatbeltProfile ?? "(version 1)(allow default)\n");
      }
    } else {
      child = spawn(req.bin, req.args, {
        stdio: ["ignore", "pipe", "pipe"],
        cwd: req.cwd,
        env: req.env,
      });
    }

    if (child.pid !== undefined) onSpawn(child.pid);

    let stdout = "";
    let stderr = "";
    let spawnFailed = false;
    let settled = false;

    const childStdout = child.stdout;
    const childStderr = child.stderr;
    if (childStdout) {
      childStdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    }
    if (childStderr) {
      childStderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    }

    child.once("error", () => { spawnFailed = true; });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      resolvePromise({ exitCode: spawnFailed ? 1 : (code ?? 1), stdout, stderr });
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
  fetchImpl: typeof fetch | undefined;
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
    });
  } catch {
    // Upstream unreachable — respond generically without leaking URL or key.
    if (!res.headersSent) writePlain(res, 502);
    res.end();
    return;
  }

  const status = upstream.status;
  const contentType = upstream.headers.get("content-type") ?? "application/json";
  try {
    res.writeHead(status, {
      "content-type": contentType,
      ...(contentType.includes("text/event-stream") ? { "cache-control": "no-cache" } : {}),
    });
    if (upstream.body) {
      type UpstreamWebStream = Parameters<typeof Readable.fromWeb>[0];
      const nodeStream = Readable.fromWeb(upstream.body as UpstreamWebStream);
      await new Promise<void>((resolvePipe, rejectPipe) => {
        nodeStream.once("error", () => rejectPipe(new Error("upstream body stream failed")));
        nodeStream.once("end", () => resolvePipe());
        nodeStream.on("data", (chunk: Buffer) => { res.write(chunk); });
      });
    }
    res.end();
  } catch {
    try { res.destroy(); } catch { /* ignore */ }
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

/**
 * Validate, lease, verify, proxy, and spawn one private-gateway child.
 * The slot lease, HTTP proxy, and tmp tree are always released in the finally.
 */
export async function launchPrivateGateway(opts: LaunchPrivateGatewayOptions): Promise<LaunchPrivateGatewayResult> {
  const config = opts.config;

  // Step A — strict credential validation (redacted failures).
  const creds = loadPrivateGatewayCredentials(config);
  if (!creds.ok) throw new PrivateGatewayLaunchError(creds.code, creds.reason);

  // Step B — concurrency lease.
  const slotOpts = opts.stateFile ? { stateFile: opts.stateFile } : {};
  const slot = acquirePrivateGatewaySlot(opts.gatewayName, config, slotOpts);
  if (!slot.ok) throw new PrivateGatewayLaunchError(slot.code, slot.reason);

  const slotLeaseId = slot.leaseId;
  let tmpDir: string | undefined;
  let proxy: Server | undefined;
  let proxyListening = false;
  let runState: {
    proxyPort: number;
    activeSlotsDuringRun: number;
    child: ChildOutcome;
  } | undefined;

  try {
    // Step C — verify the gateway actually serves the alias.
    const check = await verifyPrivateGatewayModel(config, opts.fetchImpl);
    if (!check.ok) throw new PrivateGatewayLaunchError(check.code, check.reason);

    // Step D — isolated tree + one-shot nonce.
    tmpDir = mkdtempSync(join(tmpdir(), "llm-router-pg-"));
    chmodSync(tmpDir, 0o700);
    mkdirSync(join(tmpDir, "home"));
    for (const sub of ["cfg", "data", "cache", "state"]) {
      mkdirSync(join(tmpDir, "xdg", sub), { recursive: true });
    }
    const noncePath = join(tmpDir, "nonce.key");
    const localNonce = randomBytes(32).toString("hex");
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
    const cwd = resolve(opts.cwd ?? process.cwd());
    const opencodeBin = opts.opencodeBin ?? process.env.LLM_ROUTER_OPENCODE_BIN ?? resolveDefaultOpencodeBin();

    // Resolve the credential env file's directory as an explicit secret dir
    // that must never be readable/writable by the child.
    const rawEnvFile = config.envFile;
    const expandedEnvFile = rawEnvFile.startsWith("~/") ? join(homedir(), rawEnvFile.slice(2)) : rawEnvFile;
    const secretDir = dirname(resolve(expandedEnvFile));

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
      OPENCODE_CONFIG: cfgPath,
      ...spec.env,
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_FREE_MODELS: "1",
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_CHANNEL_DB: "1",
    };

    const seatbeltProfile = buildSeatbeltProfile({
      opencodeBin,
      tmpDir,
      cwd,
      allowRw: opts.allowRw,
      proxyPort: resolvedPort,
      secretDirs: [secretDir],
    });

    proxyCtx.peerCheck = opts.resolvePeerPid ?? defaultResolvePeerPid(opencodeBin);

    const child = await (opts.runChild ?? defaultLaunchRunner)(
      {
        bin: opencodeBin,
        args: ["run", "--standalone", "-m", `${providerId}/${opts.model}`, ...(opts.args ?? [])],
        cwd,
        env: childEnv,
        seatbeltProfile,
      },
      (pid) => { proxyCtx.spawnedPid = pid; },
    );

    const activeSlotsDuringRun = activePrivateGatewaySlots(opts.gatewayName, slotOpts);
    runState = {
      proxyPort: resolvedPort,
      activeSlotsDuringRun,
      child,
    };
  } finally {
    releasePrivateGatewaySlot(slotLeaseId, slotOpts);
    if (proxy && proxyListening) {
      proxy.closeAllConnections?.();
      await new Promise<void>((resolveClose) => {
        proxy!.close(() => resolveClose());
      });
    }
    if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  }

  const activeSlotsAfter = activePrivateGatewaySlots(opts.gatewayName, slotOpts);
  if (!runState) {
    // The try block either completed or threw through the finally. Reaching
    // here without a result is a programming error, not an expected path.
    throw new PrivateGatewayLaunchError("private_gateway_unavailable", "launch did not produce a result");
  }
  return {
    ok: runState.child.exitCode === 0,
    exitCode: runState.child.exitCode,
    leaseId: slotLeaseId,
    proxyPort: runState.proxyPort,
    activeSlotsDuringRun: runState.activeSlotsDuringRun,
    activeSlotsAfter,
    stdout: runState.child.stdout,
    stderr: runState.child.stderr,
  };
}
