import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { readOrcaActivity, type OrcaActivity } from "./orca.js";
import { runText } from "./probe.js";

/**
 * Machine-capacity probes, ported from firstmate's `bin/fm-capacity-lib.sh`
 * (and matching usage-axi's `machine.ts`), so the router can judge capacity from
 * usage-axi plus local readings. Every probe returns a real reading or `null`;
 * a probe never fabricates a neutral value, and an unreadable signal never
 * refuses by itself (the route simply reports what it could not measure).
 *
 * Cross-platform rules:
 *  - free memory: macOS `memory_pressure -Q` free percent (falling back to
 *    vm_stat free+speculative); Linux MemAvailable as a share of MemTotal.
 *  - memory pressure: macOS `kern.memorystatus_vm_pressure_level` (1 normal, 2
 *    warn, 4 critical); Linux PSI `/proc/pressure/memory` some avg10 (<5 normal,
 *    <20 warn, else critical). Unreadable means `unknown`.
 *  - swap: macOS `vm.swapusage` + `vm_stat` Swapouts; Linux /proc/meminfo
 *    SwapTotal/SwapFree + /proc/vmstat pswpout.
 *  - workers: mirror usage-axi invocation roots, with Orca state and
 *    sampled process activity. Only active roots count against the ceiling.
 *  - suite count: running test-suite roots in `ps args`. A test runner whose
 *    ancestor is also a test runner (`npm test` -> `sh -c vitest` -> `node
 *    vitest`) collapses into that ancestor, so one run counts once.
 *
 * Test/diagnostic seams (a MEASUREMENT, never a disable): the `LLM_ROUTER_*`
 * environment variables below, or a whole gauge fixture via
 * `LLM_ROUTER_MACHINE_JSON=<file>` shaped like `MachineGauges`.
 */

export type MemoryPressureLevel = "normal" | "warn" | "critical" | null;

export interface WorkerGauges {
  agents: number | null;
  totalAgents?: number | null;
  idleAgents?: number | null;
  idleByAdapter?: Record<string, number> | null;
  excludedHelpers?: number | null;
  roots?: AgentRoot[];
}

export interface MachineGauges extends WorkerGauges {
  loadPerCore: number | null;
  memoryFreePct: number | null;
  memoryPressure: MemoryPressureLevel;
  swapUsedPct: number | null;
  swapouts: number | null;
  /** True when no test suite is running; legacy boolean view of `suiteCount`. */
  suiteSlotFree: boolean | null;
  /** Running test-suite roots (one per run, not per child process). */
  suiteCount?: number | null;
  /** Explicit probe ceiling, else the measured slot total, else the default ceiling. */
  llamaParallel: number | null;
  llamaSlotsTotal: number | null;
  llamaSlotsBusy: number | null;
  /** True when at least one local inference slot is free; null when unreadable. */
  llamaSlotFree: boolean | null;
}

const ROOT_REASONS = [
  "orca-working", "orca-active", "orca-done", "orca-idle",
  "runnable", "cpu-delta", "active-descendant", "idle-orphan", "quiet", "unmeasured",
] as const;

/** Legacy fixture roots have no state. Live roots never include the argv body. */
export interface AgentRoot {
  pid: number;
  comm: string;
  match: string;
  via: "comm" | "argv";
  state?: "active" | "idle";
  stateReason?: (typeof ROOT_REASONS)[number];
}

const WORKER_NAMES = [
  "claude",
  "codex",
  "opencode",
  "pi",
  "pi-signed",
  "grok",
  "kimi",
  "cline",
  "cursor-agent",
  "copilot",
  "muse",
  "agy",
  "vibe",
  "mistral-vibe",
];

const EXACT_WORKER_NAMES = new Set(["vibe", "mistral-vibe"]);

/**
 * The worker names a harness's invocation roots are counted under. Most
 * harnesses match their own name; `mistral-vibe` runs as the `vibe` binary and
 * `cursor` as `cursor-agent`.
 */
const HARNESS_WORKER_NAMES: Record<string, string[]> = {
  "mistral-vibe": ["vibe", "mistral-vibe"],
  cursor: ["cursor-agent"],
};

/** The worker-root match names a harness's agents run under. */
export function harnessWorkerNames(harness: string): string[] {
  return HARNESS_WORKER_NAMES[harness] ?? [harness];
}

/**
 * How many workers of one harness are currently running, counted from the
 * auditable invocation `roots` the fleet reading carries. `null` when the
 * root list was never measured, so a caller can fail closed instead of
 * guessing.
 */
export function countHarnessWorkers(
  gauges: Pick<MachineGauges, "roots">,
  harness: string,
): number | null {
  if (!gauges.roots) return null;
  const names = new Set(harnessWorkerNames(harness));
  return gauges.roots.filter((root) => root.state !== "idle" && names.has(root.match)).length;
}

const TEST_RUNNER_RE =
  /(?:^|[\s/])(vitest|jest|mocha|ava|tap|pytest|phpunit|rspec|go test|cargo test|npm (?:run )?test|pnpm (?:run )?test|yarn (?:run )?test|bun (?:run )?test|deno test|gradle (?:run )?test|mvn (?:run )?test)(?:$|[\s])/;

function readProc(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function envNumber(name: string): number | null | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  if (raw === "unknown") return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function envBool(name: string): boolean | null | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  if (raw === "1" || raw === "true" || raw === "busy") return false;
  if (raw === "0" || raw === "false" || raw === "free") return true;
  return null;
}

function roundPct(value: number): number {
  return Math.round(value * 10) / 10;
}

/** macOS pressure level codes: 1 normal, 2 warn, 4 critical. */
export function pressureFromLevel(value: string | null): MemoryPressureLevel {
  switch (value) {
    case "1":
      return "normal";
    case "2":
      return "warn";
    case "4":
      return "critical";
    default:
      return null;
  }
}

/** Linux PSI avg10 -> level, matching fm-capacity-lib's conservative marks. */
export function pressureFromPsiAvg10(value: number | null): MemoryPressureLevel {
  if (value === null || !Number.isFinite(value)) return null;
  if (value < 5) return "normal";
  if (value < 20) return "warn";
  return "critical";
}

export function pressureFromText(text: string | null): MemoryPressureLevel {
  const match = text?.match(/^some\s+.*?avg10=([0-9.]+)/m);
  return match ? pressureFromPsiAvg10(Number(match[1])) : null;
}

export function swapPercent(totalMb: number | null, usedMb: number | null): number | null {
  if (totalMb === null || usedMb === null || totalMb <= 0) return null;
  return roundPct((usedMb / totalMb) * 100);
}

type ProcessRow = {
  pid: number;
  ppid: number;
  rss: number;
  comm: string;
  stat?: string;
  cpuMs?: number;
};

function parsePs(line: string): ProcessRow | null {
  // Old captures end in comm alone. Live ps adds stat and cumulative CPU time
  // (Darwin mm:ss.cc, Linux [days-]hh:mm:ss) before the unbounded path.
  const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(?:(\S+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)\s+)?(.+)$/);
  if (!match) return null;
  const [, pid, ppid, rss, stat, days, hours, minutes, seconds, comm] = match;
  const cpuMs = stat ? Math.round(1000 * (Number(days ?? 0) * 86400 +
    Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds))) : undefined;
  return { pid: Number(pid), ppid: Number(ppid), rss: Number(rss), comm, stat, cpuMs };
}

function baseName(path: string): string {
  const index = path.lastIndexOf("/");
  return index >= 0 ? path.slice(index + 1) : path;
}

/**
 * The adapter a command basename names, if any: an exact adapter name, or an
 * adapter followed by `-`, `_`, or `.` (e.g. `codex.js`, `muse-bin-1`). Exact
 * equality is checked across the whole list first so `pi-signed` resolves to
 * itself rather than to the `pi` prefix. Names in EXACT_WORKER_NAMES never get
 * the prefix extension, so `vibe-app-server` does not read as `vibe`.
 * Deliberately not a bare substring: `pip` must never read as `pi`.
 */
function namesWorkerMatch(value: string): string | null {
  if (WORKER_NAMES.includes(value)) return value;
  for (const name of WORKER_NAMES) {
    if (EXACT_WORKER_NAMES.has(name)) continue;
    if (value.startsWith(`${name}-`) || value.startsWith(`${name}_`) || value.startsWith(`${name}.`)) {
      return name;
    }
  }
  return null;
}

/** Exact-only names match the interpreter command, never a later project path. */
function argvNamesWorkerMatch(value: string): string | null {
  const command = value.trim().split(/\s+/).slice(1).find((token) => !token.startsWith("-"));
  for (const name of WORKER_NAMES) {
    if (EXACT_WORKER_NAMES.has(name)) {
      if (command !== undefined && baseName(command) === name) return name;
      continue;
    }
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|/|\\s)${escaped}([-_./]|\\s|$)`).test(value)) return name;
  }
  return null;
}

function argvFrom(line: string): { pid: number; args: string } | null {
  const match = line.match(/^\s*(\d+)\s+(.*)$/);
  if (!match) return null;
  return { pid: Number(match[1]), args: match[2] };
}

/**
 * Cursor private-worker / worker-start processes are long-lived service
 * daemons, not coding-agent task sessions. Token match on argv only, so a
 * standalone `cursor-agent` task still counts. `private-worker` and
 * `worker-start` are the flag forms; `worker … start` is the documented
 * `agent worker start` subcommand (flags may sit between the two words).
 */
const CURSOR_DAEMON_TOKEN_RE = /\b(?:private[-_]worker|worker-start)\b/i;
const CURSOR_WORKER_START_RE = /\bworker\b(?:\s+\S+)*\s+\bstart\b/i;

function isCursorBackgroundDaemon(match: string, args: string): boolean {
  if (match !== "cursor-agent") return false;
  return CURSOR_DAEMON_TOKEN_RE.test(args) || CURSOR_WORKER_START_RE.test(args);
}

/** True when `pid` has an ancestor (not itself) in `targets`. Depth-capped. */
function hasAncestorIn(
  pid: number,
  parent: ReadonlyMap<number, number>,
  targets: ReadonlySet<number>,
): boolean {
  let current = parent.get(pid);
  for (let depth = 0; depth < 64; depth += 1) {
    if (current === undefined) return false;
    if (targets.has(current)) return true;
    current = parent.get(current);
  }
  return false;
}

/** Every pid in the process tree rooted at `rootPid`, from a comm snapshot. */
export function processTreePids(commSnapshot: string | null, rootPid: number): Set<number> {
  const tree = new Set<number>([rootPid]);
  if (!commSnapshot) return tree;
  const children = new Map<number, number[]>();
  for (const line of commSnapshot.split("\n")) {
    const parsed = parsePs(line);
    if (!parsed) continue;
    const siblings = children.get(parsed.ppid);
    if (siblings) siblings.push(parsed.pid);
    else children.set(parsed.ppid, [parsed.pid]);
  }
  const stack = [rootPid];
  while (stack.length) {
    const parent = stack.pop() as number;
    for (const child of children.get(parent) ?? []) {
      if (tree.has(child)) continue;
      tree.add(child);
      stack.push(child);
    }
  }
  return tree;
}

/** The result of one fleet reading over two ps snapshots. */
export type FleetReading = Required<Omit<WorkerGauges, "roots">> & {
  procs: number | null;
  residentMb: number | null;
  /**
   * The counted roots behind `agents`, or `null` when the snapshot was
   * unreadable: an unreadable probe must never look like a measured zero.
   */
  roots: AgentRoot[] | null;
};

type Invocation = Pick<AgentRoot, "pid" | "comm" | "match" | "via">;

function isOpenCodeService(args: string, comm: string): boolean {
  // ps flattens argv, so the executable path may contain spaces. Inspect only
  // the first command, even when a run prompt mentions another invocation.
  const executable = args.startsWith(comm) && (args.length === comm.length || /\s/.test(args[comm.length]))
    ? comm
    : args.match(/^(?:opencode|.*?\/opencode)(?=\s)/)?.[0];
  if (!executable) return false;
  const [command, ...options] = args.slice(executable.length).trim().split(/\s+/);
  if (command !== "serve") return false;
  for (const option of options) {
    if (option === "--") break;
    if (option === "--service") return true;
  }
  return false;
}

function sameProcess(first: ProcessRow, later?: ProcessRow): later is ProcessRow {
  return later !== undefined && first.ppid === later.ppid && first.comm === later.comm;
}

function activity(row: ProcessRow, args?: string, later?: ProcessRow): "runnable" | "cpu-delta" | undefined {
  if (baseName(row.comm) === "opencode" && args && isOpenCodeService(args, row.comm)) return;
  if (row.stat?.startsWith("R")) return "runnable";
  // A single Darwin accounting tick can be an idle prompt repaint.
  if (sameProcess(row, later) && row.cpuMs !== undefined && later.cpuMs !== undefined &&
      later.cpuMs - row.cpuMs >= 20) return "cpu-delta";
}

function processArgs(snapshot?: string | null): Map<number, string> {
  const argv = new Map<number, string>();
  for (const line of (snapshot ?? "").split("\n")) {
    const parsed = argvFrom(line);
    if (parsed) argv.set(parsed.pid, parsed.args);
  }
  return argv;
}

/** Resolve each sample through its own parent chain, stopping at desktop helpers. */
function workerRoot(
  row: ProcessRow,
  processes: ReadonlyMap<number, ProcessRow>,
  roots: ReadonlySet<number>,
): ProcessRow | undefined {
  let current: ProcessRow | undefined = row;
  for (let depth = 0; current && depth < 64; depth += 1) {
    if (current.comm.includes("/ChatGPT.app/Contents/")) return;
    if (roots.has(current.pid)) return current;
    current = processes.get(current.ppid);
  }
}

/** Collapse matching descendants before attributing activity. Resource totals
 * cover the entire retained fleet, including idle invocations. */
export function readFleet(
  commSnapshot: string | null,
  argvSnapshot: string | null,
  excludePids: ReadonlySet<number> = new Set(),
  laterSnapshot?: string | null,
  orca?: OrcaActivity,
  laterArgvSnapshot?: string | null,
): FleetReading {
  if (!commSnapshot) return {
    agents: null, totalAgents: null, idleAgents: null, excludedHelpers: null,
    idleByAdapter: null, procs: null, residentMb: null, roots: null,
  };
  const later = new Map<number, ProcessRow>();
  for (const line of (laterSnapshot ?? "").split("\n")) {
    const row = parsePs(line);
    if (row && !excludePids.has(row.pid)) later.set(row.pid, row);
  }
  const argv = processArgs(argvSnapshot);
  const laterArgv = processArgs(laterArgvSnapshot);
  const parent = new Map<number, number>();
  const processes = new Map<number, ProcessRow>();
  const desktop = new Set<number>();
  const providers = new Set<number>();
  const daemons = new Set<number>();
  const matches: Invocation[] = [];
  for (const line of commSnapshot.split("\n")) {
    const parsed = parsePs(line);
    if (!parsed || excludePids.has(parsed.pid)) continue;
    parent.set(parsed.pid, parsed.ppid);
    processes.set(parsed.pid, parsed);
    const base = baseName(parsed.comm);
    if (parsed.comm.includes("/ChatGPT.app/Contents/")) desktop.add(parsed.pid);
    if (base === "orca-provider-exec") providers.add(parsed.pid);
    let match = namesWorkerMatch(base);
    let via: AgentRoot["via"] = "comm";
    if (!match && (base.startsWith("node") || base.startsWith("python"))) {
      match = argvNamesWorkerMatch(argv.get(parsed.pid) ?? "");
      via = "argv";
    }
    if (!match) continue;
    if (isCursorBackgroundDaemon(match, argv.get(parsed.pid) ?? "")) {
      daemons.add(parsed.pid);
      continue;
    }
    matches.push({ pid: parsed.pid, comm: base, match, via });
  }
  const matching = new Set(matches.map((entry) => entry.pid));
  const invocations = matches.filter(
    (entry) => !hasAncestorIn(entry.pid, parent, matching) && !hasAncestorIn(entry.pid, parent, daemons),
  );
  const workers = invocations.filter(
    ({ pid }) => !desktop.has(pid) && !hasAncestorIn(pid, parent, desktop),
  );
  const rootPids = new Set(workers.map(({ pid }) => pid));
  const descendants = new Set<number>();
  let residentKb = 0;
  let procs = 0;
  for (const row of processes.values()) {
    const root = workerRoot(row, processes, rootPids);
    if (root === undefined) continue;
    residentKb += row.rss;
    procs += 1;
    if (row !== root && activity(row, argv.get(row.pid), later.get(row.pid))) descendants.add(root.pid);
  }

  // Attribute runnable tools using the later tree, even if a wrapper was
  // created or reparented between samples. Resource totals stay on sample one.
  const runnableRoots = new Set<number>();
  for (const row of later.values()) {
    if (!activity(row, laterArgv.get(row.pid) ?? argv.get(row.pid))) continue;
    const root = workerRoot(row, later, rootPids);
    if (!root || !sameProcess(root, processes.get(root.pid))) continue;
    if (row === root) runnableRoots.add(root.pid);
    else descendants.add(root.pid);
  }

  const structured = new Map<string, Set<number>>();
  for (const { pid, match } of workers) {
    if (!hasAncestorIn(pid, parent, providers)) continue;
    const group = structured.get(match) ?? new Set<number>();
    group.add(pid);
    structured.set(match, group);
  }
  const roots = workers.map((worker): AgentRoot => {
    const { pid, match } = worker;
    const row = processes.get(pid)!;
    let session = orca?.panes.get(pid);
    let ancestor: number | undefined = row.ppid;
    for (let depth = 0; !session && ancestor !== undefined && depth < 64; depth += 1) {
      session = orca?.panes.get(ancestor);
      ancestor = parent.get(ancestor);
    }
    const chat = orca?.chats.get(match);
    const group = structured.get(match);
    if (!session && chat && group?.has(pid) && group.size === chat.count) {
      session = chat.state;
    }
    if (session === "working" || session === "active") {
      return { ...worker, state: "active", stateReason: `orca-${session}` };
    }
    if (!session) {
      const own = runnableRoots.has(pid) ? "runnable" : activity(row, argv.get(pid), later.get(pid));
      const reason = own ?? (descendants.has(pid) ? "active-descendant" : !row.stat ? "unmeasured" : undefined);
      if (reason) return { ...worker, state: "active", stateReason: reason };
    }
    return {
      ...worker, state: "idle",
      stateReason: session ? `orca-${session}` : row.ppid === 1 ? "idle-orphan" : "quiet",
    };
  });
  return {
    ...summarizeRoots(roots),
    excludedHelpers: invocations.length - workers.length,
    procs, residentMb: Math.floor(residentKb / 1024),
    // Without argv, interpreter workers may be missing. Fail closed for harness caps.
    roots: argvSnapshot ? roots : null,
  };
}

/**
 * Count live worker roots, matching usage-axi's invocation-root rule. Kept as
 * the narrow, exported entry point existing callers use; `readFleet` carries
 * the same rule plus the auditable roots and the tree sums.
 */
export function countWorkerRoots(
  commSnapshot: string | null,
  argvSnapshot: string | null,
  excludePids: ReadonlySet<number> = new Set(),
): number | null {
  return readFleet(commSnapshot, argvSnapshot, excludePids).agents;
}

/**
 * Count live test-suite roots over the two `ps` snapshots. A matching process
 * whose ancestor also matches is a child of the same run and collapses into
 * that ancestor, so `npm test` -> `sh -c vitest run` -> `node vitest` counts
 * once. Without a comm snapshot there is no parent map, so each matching
 * process counts on its own. Null when there is no argv snapshot. Pure.
 */
export function countSuiteRoots(
  commSnapshot: string | null,
  argvSnapshot: string | null,
  excludePids: ReadonlySet<number> = new Set(),
): number | null {
  if (!argvSnapshot) return null;
  const parent = new Map<number, number>();
  for (const line of (commSnapshot ?? "").split("\n")) {
    const parsed = parsePs(line);
    if (parsed) parent.set(parsed.pid, parsed.ppid);
  }
  const matching = new Set<number>();
  for (const line of argvSnapshot.split("\n")) {
    const parsed = argvFrom(line);
    if (!parsed || excludePids.has(parsed.pid)) continue;
    if (TEST_RUNNER_RE.test(parsed.args)) matching.add(parsed.pid);
  }
  let roots = 0;
  for (const pid of matching) {
    if (!hasAncestorIn(pid, parent, matching)) roots += 1;
  }
  return roots;
}

async function probeMemoryPressure(): Promise<MemoryPressureLevel> {
  const override = process.env["LLM_ROUTER_MEM_PRESSURE"];
  if (override !== undefined) {
    return override === "normal" || override === "warn" || override === "critical"
      ? override
      : null;
  }
  return pressureFromLevel(await runText("sysctl", ["-n", "kern.memorystatus_vm_pressure_level"])) ??
    pressureFromText(readProc("/proc/pressure/memory"));
}

async function probeSwap(): Promise<{ swapUsedPct: number | null; swapouts: number | null }> {
  const total = envNumber("LLM_ROUTER_SWAP_TOTAL_MB");
  const used = envNumber("LLM_ROUTER_SWAP_USED_MB");
  const swapouts = envNumber("LLM_ROUTER_SWAPOUTS");
  if (total !== undefined || used !== undefined || swapouts !== undefined) {
    return {
      swapUsedPct: swapPercent(total ?? null, used ?? null),
      swapouts: swapouts ?? null,
    };
  }
  const swapusage = await runText("sysctl", ["-n", "vm.swapusage"]);
  if (swapusage) {
    const totalMb = parseMb(swapusage, /total = ([0-9.]+)M/);
    const usedMb = parseMb(swapusage, /used = ([0-9.]+)M/);
    const vmStat = await runText("vm_stat", []);
    const swapoutsMatch = vmStat?.match(/^Swapouts:\s+([\d.]+)/m);
    const out = swapoutsMatch ? Number(swapoutsMatch[1].replace(/\./g, "")) : null;
    return { swapUsedPct: swapPercent(totalMb, usedMb), swapouts: Number.isFinite(out) ? out : null };
  }
  const meminfo = readProc("/proc/meminfo");
  if (meminfo) {
    const totalKb = matchKb(meminfo, "SwapTotal");
    const freeKb = matchKb(meminfo, "SwapFree");
    const totalMb = totalKb === null ? null : Math.round(totalKb / 1024);
    const usedMb = totalKb === null || freeKb === null ? null : Math.round((totalKb - freeKb) / 1024);
    const vmstat = readProc("/proc/vmstat");
    const pswpout = vmstat?.match(/^pswpout (\d+)/m);
    return {
      swapUsedPct: swapPercent(totalMb, usedMb),
      swapouts: pswpout ? Number(pswpout[1]) : null,
    };
  }
  return { swapUsedPct: null, swapouts: null };
}

function parseMb(text: string, re: RegExp): number | null {
  const match = text.match(re);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) ? Math.round(value) : null;
}

function matchKb(text: string, key: string): number | null {
  const match = text.match(new RegExp(`^${key}:\\s+(\\d+)`, "m"));
  return match ? Number(match[1]) : null;
}

async function probeMemoryFreePct(): Promise<number | null> {
  const override = envNumber("LLM_ROUTER_MEM_FREE_PCT");
  if (override !== undefined) return override;
  if (process.platform === "darwin") {
    const report = await runText("memory_pressure", ["-Q"]);
    const match = report?.match(/System-wide memory free percentage:\s*(\d+)%/i);
    if (match) return Number(match[1]);
    const vmStat = await runText("vm_stat", []);
    const memsize = await runText("sysctl", ["-n", "hw.memsize"]);
    if (vmStat && memsize) {
      const page = vmStat.match(/page size of (\d+)/);
      const free = vmStat.match(/^Pages free:\s+(\d+)/m);
      const spec = vmStat.match(/^Pages speculative:\s+(\d+)/m);
      if (page && free && Number(memsize) > 0) {
        const pages = Number(free[1]) + (spec ? Number(spec[1]) : 0);
        const freeMb = (pages * Number(page[1])) / 1024 / 1024;
        return roundPct((freeMb / (Number(memsize) / 1024 / 1024)) * 100);
      }
    }
    return null;
  }
  const meminfo = readProc("/proc/meminfo");
  if (!meminfo) return null;
  const totalKb = matchKb(meminfo, "MemTotal");
  const availableKb = matchKb(meminfo, "MemAvailable");
  if (totalKb === null || availableKb === null || totalKb <= 0) return null;
  return roundPct((availableKb / totalKb) * 100);
}

async function probeLoadPerCore(): Promise<number | null> {
  const override = envNumber("LLM_ROUTER_LOAD_PER_CORE");
  if (override !== undefined) return override;
  let cores: number | null = null;
  const coresOverride = envNumber("LLM_ROUTER_CORES");
  if (coresOverride !== undefined) cores = coresOverride;
  if (cores === null || cores === undefined) {
    const sysctl = await runText("sysctl", ["-n", "hw.logicalcpu"]);
    const nproc = sysctl ?? await runText("nproc", []);
    cores = nproc && /^\d+$/.test(nproc) && Number(nproc) > 0 ? Number(nproc) : null;
  }
  const loadOverride = envNumber("LLM_ROUTER_LOAD1");
  let load: number | null = loadOverride ?? null;
  if (loadOverride === undefined) {
    const sysctl = await runText("sysctl", ["-n", "vm.loadavg"]);
    const match = sysctl?.match(/\{?\s*([0-9.]+)/);
    if (match) load = Number(match[1]);
    if (load === null) {
      const proc = readProc("/proc/loadavg");
      if (proc) load = Number(proc.split(/\s+/)[0]);
    }
  }
  if (load === null || !Number.isFinite(load) || cores === null || cores <= 0) return null;
  return Math.round((load / cores) * 1000) / 1000;
}

/** Retain only the audit fields. Legacy fixtures may lack both state fields. */
function parseRoots(value: unknown): AgentRoot[] | null {
  if (!Array.isArray(value)) return null;
  const roots: AgentRoot[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") return null;
    const { pid, comm, match, via, state, stateReason } = entry;
    if (!Number.isSafeInteger(pid) || pid <= 0 || !WORKER_NAMES.includes(match) ||
        typeof comm !== "string" || baseName(comm) !== comm ||
        (via !== "comm" && via !== "argv")) return null;
    if (state === undefined && stateReason === undefined) {
      roots.push({ pid, comm, match, via });
    } else if ((state === "active" || state === "idle") && ROOT_REASONS.includes(stateReason)) {
      roots.push({ pid, comm, match, via, state, stateReason });
    } else {
      return null;
    }
  }
  return roots;
}

function parseIdle(idle: unknown): Record<string, number> | null {
  return idle && typeof idle === "object" && !Array.isArray(idle) ? Object.fromEntries(
    Object.entries(idle).filter(([name, count]) =>
      WORKER_NAMES.includes(name) && Number.isSafeInteger(count) && count >= 0),
  ) : null;
}

function summarizeRoots(roots: AgentRoot[]) {
  const idleByAdapter: Record<string, number> = {};
  let idleAgents = 0;
  for (const { state, match } of roots) {
    if (state !== "idle") continue;
    idleAgents += 1;
    idleByAdapter[match] = (idleByAdapter[match] ?? 0) + 1;
  }
  return { agents: roots.length - idleAgents, totalAgents: roots.length, idleAgents, idleByAdapter };
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Usage telemetry must describe one complete fleet before it can replace local counts. */
export function completeWorkerReading(machine: Partial<WorkerGauges>): WorkerGauges | null {
  const { agents, totalAgents, idleAgents, excludedHelpers, idleByAdapter } = machine;
  if (!isCount(agents) || !isCount(totalAgents) || !isCount(idleAgents) || !isCount(excludedHelpers) ||
      !idleByAdapter || typeof idleByAdapter !== "object" || Array.isArray(idleByAdapter)) return null;
  const roots = parseRoots(machine.roots);
  if (!roots || roots.length !== totalAgents || roots.some((root) => !root.state) ||
      new Set(roots.map((root) => root.pid)).size !== totalAgents) return null;
  const expected = summarizeRoots(roots);
  if (agents !== expected.agents || idleAgents !== expected.idleAgents ||
      Object.keys(idleByAdapter).length !== Object.keys(expected.idleByAdapter).length ||
      Object.entries(expected.idleByAdapter).some(([adapter, count]) => idleByAdapter[adapter] !== count)) {
    return null;
  }
  return { ...expected, excludedHelpers, roots };
}

/** Read a complete gauge fixture from `LLM_ROUTER_MACHINE_JSON`, when set. */
export function readMachineFixture(): Partial<MachineGauges> | null {
  const path = process.env["LLM_ROUTER_MACHINE_JSON"];
  if (!path) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
  const num = (key: string): number | null => (typeof raw[key] === "number" ? (raw[key] as number) : null);
  const pressure = raw["memoryPressure"];
  const roots = parseRoots(raw["roots"]);
  const agents = num("agents");
  const derived = roots && agents === null ? summarizeRoots(roots) : null;
  return {
    ...(roots ? { roots } : {}),
    agents: agents ?? derived?.agents ?? null,
    totalAgents: num("totalAgents") ?? derived?.totalAgents ?? null,
    idleAgents: num("idleAgents") ?? derived?.idleAgents ?? null,
    excludedHelpers: num("excludedHelpers"),
    idleByAdapter: parseIdle(raw["idleByAdapter"]) ?? derived?.idleByAdapter ?? null,
    loadPerCore: num("loadPerCore"),
    memoryFreePct: num("memoryFreePct"),
    memoryPressure:
      pressure === "normal" || pressure === "warn" || pressure === "critical" ? pressure : null,
    swapUsedPct: num("swapUsedPct"),
    swapouts: num("swapouts"),
    suiteSlotFree: typeof raw["suiteSlotFree"] === "boolean" ? (raw["suiteSlotFree"] as boolean) : null,
    suiteCount: num("suiteCount"),
    llamaParallel: num("llamaParallel"),
    llamaSlotsTotal: num("llamaSlotsTotal"),
    llamaSlotsBusy: num("llamaSlotsBusy"),
    llamaSlotFree: typeof raw["llamaSlotFree"] === "boolean" ? (raw["llamaSlotFree"] as boolean) : null,
  };
}

export const DEFAULT_LLAMA_SLOTS_URL = "http://100.85.233.75:8888/health";
const LLAMA_PROBE_TIMEOUT_MS = 2000;
const MAX_LLAMA_PROBE_BYTES = 256 * 1024;

type FoldedLlamaSlots = {
  llamaSlotsTotal: number | null;
  llamaSlotsBusy: number | null;
  llamaSlotFree: boolean | null;
};

const NULL_LLAMA_SLOTS: FoldedLlamaSlots = {
  llamaSlotsTotal: null,
  llamaSlotsBusy: null,
  llamaSlotFree: null,
};

export interface TensorFoldMetricsReading {
  lanes: number | null;
  requestsRunning: number | null;
  requestsWaiting: number | null;
  engineParked: boolean;
}

/** Configured --parallel fallback ceiling when the live slot probe reports no total. */
export function llamaParallelCeiling(): number {
  const override = envNumber("LLM_ROUTER_LLAMA_PARALLEL");
  if (override !== undefined && override !== null && override > 0) return override;
  return 2;
}

export function llamaSlotsUrl(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const raw = env["LLM_ROUTER_LLAMA_SLOTS_URL"];
  if (raw === "off" || raw === "0") return null;
  if (raw && raw.length > 0) return raw;
  return DEFAULT_LLAMA_SLOTS_URL;
}

function nonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

const PROMETHEUS_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/**
 * Parse TensorFold Prometheus `/metrics` gauges (`tensorfold:requests_running`,
 * `tensorfold:requests_waiting`, `tensorfold:lanes`, `tensorfold:engine_parked`).
 * Rejects truncated, duplicated, or corrupt scrapes where only one of
 * running/waiting appears while the engine is active. Pure.
 */
export function parseTensorFoldMetrics(text: string | null): TensorFoldMetricsReading | null {
  if (!text || typeof text !== "string") return null;
  let lanes: number | null = null;
  let requestsRunning: number | null = null;
  let requestsWaiting: number | null = null;
  let engineParked = false;
  let sawEngineParked = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match =
      /^tensorfold:(requests_running|requests_waiting|lanes|engine_parked)(?:\{\})?\s+(\S+)(?:\s+[+-]?\d+)?$/.exec(
        line,
      );
    if (!match) {
      if (/^tensorfold:(requests_running|requests_waiting|lanes|engine_parked)(?![a-zA-Z0-9_:])/.test(line)) return null;
      continue;
    }
    const [, metric, rawVal] = match;
    if (!rawVal || !PROMETHEUS_DECIMAL_RE.test(rawVal)) {
      return null;
    }
    const parsed = Number(rawVal);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || !Number.isSafeInteger(parsed)) {
      return null;
    }
    if (metric === "lanes") {
      if (lanes !== null || parsed <= 0) return null;
      lanes = parsed;
    } else if (metric === "requests_running") {
      if (requestsRunning !== null || parsed < 0) return null;
      requestsRunning = parsed;
    } else if (metric === "requests_waiting") {
      if (requestsWaiting !== null || parsed < 0) return null;
      requestsWaiting = parsed;
    } else if (metric === "engine_parked") {
      if (sawEngineParked || (parsed !== 0 && parsed !== 1)) return null;
      engineParked = parsed === 1;
      sawEngineParked = true;
    }
  }

  if (requestsRunning !== null && requestsWaiting !== null) {
    return { lanes, requestsRunning, requestsWaiting, engineParked };
  }
  if (sawEngineParked && engineParked && requestsRunning === null && requestsWaiting === null) {
    return { lanes, requestsRunning: null, requestsWaiting: null, engineParked: true };
  }
  return null;
}

type ParsedTensorFoldHealth =
  | { kind: "unhealthy" }
  | { kind: "ok"; maxBatchSize: number | null; busy: number | null };

function parseTensorFoldHealth(payload: unknown): ParsedTensorFoldHealth | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  if ("status" in record && record["status"] !== "ok") return { kind: "unhealthy" };
  if ("ok" in record && record["ok"] !== true) return { kind: "unhealthy" };

  let maxBatchSize: number | null = null;
  if ("max_batch_size" in record && record["max_batch_size"] !== undefined && record["max_batch_size"] !== null) {
    maxBatchSize = positiveInt(record["max_batch_size"]);
    if (maxBatchSize === null) return { kind: "unhealthy" };
  }

  if (record["status"] === "ok") {
    if ("live" in record) {
      const rawLive = record["live"];
      if (rawLive === null) {
        return maxBatchSize !== null ? { kind: "ok", maxBatchSize, busy: null } : null;
      }
      if (!rawLive || typeof rawLive !== "object" || Array.isArray(rawLive)) {
        return { kind: "unhealthy" };
      }
      const live = rawLive as Record<string, unknown>;
      const connections = nonNegativeInt(live["connections"]);
      if (connections === null) return { kind: "unhealthy" };
      let waiting = 0;
      if ("waiting" in live && live["waiting"] !== undefined && live["waiting"] !== null) {
        const parsedWaiting = nonNegativeInt(live["waiting"]);
        if (parsedWaiting === null) return { kind: "unhealthy" };
        waiting = parsedWaiting;
      }
      // TensorFold `live.connections` reports active model HTTP requests (running + waiting),
      // so `waiting` is a subset rather than an additive term.
      return { kind: "ok", maxBatchSize, busy: Math.max(connections, waiting) };
    }
    return maxBatchSize !== null ? { kind: "ok", maxBatchSize, busy: null } : null;
  }

  if (record["ok"] === true && record["backend"] === "tensorfold") {
    const running = nonNegativeInt(record["requests_running"]);
    if (running === null) return { kind: "unhealthy" };
    let waiting = 0;
    if ("requests_waiting" in record && record["requests_waiting"] !== undefined && record["requests_waiting"] !== null) {
      const parsedWaiting = nonNegativeInt(record["requests_waiting"]);
      if (parsedWaiting === null) return { kind: "unhealthy" };
      waiting = parsedWaiting;
    }
    return { kind: "ok", maxBatchSize, busy: running + waiting };
  }

  return null;
}

/**
 * Fold a TensorFold `/health` (+ optional `/metrics`) reading or legacy
 * llama.cpp `/slots` JSON array into busy/total/free slot gauges. Pure.
 */
export function foldLlamaSlots(
  parallel: number,
  payload: unknown,
  metricsText?: string | null,
): FoldedLlamaSlots {
  if (Array.isArray(payload)) {
    if (metricsText !== undefined || payload.length === 0) return { ...NULL_LLAMA_SLOTS };
    let busy = 0;
    for (const slot of payload) {
      if (!slot || typeof slot !== "object") continue;
      if ((slot as { is_processing?: unknown }).is_processing === true) busy += 1;
    }
    const total = payload.length;
    return {
      llamaSlotsTotal: total,
      llamaSlotsBusy: busy,
      llamaSlotFree: busy < total,
    };
  }

  const health = parseTensorFoldHealth(payload);
  if (health?.kind !== "ok") return { ...NULL_LLAMA_SLOTS };
  const metrics = parseTensorFoldMetrics(metricsText ?? null);
  if (metricsText !== undefined && metricsText !== null && metrics === null) {
    return { ...NULL_LLAMA_SLOTS };
  }

  let busy: number | null = null;
  if (metrics?.engineParked) {
    busy = 0;
  } else if (metrics && metrics.requestsRunning !== null && metrics.requestsWaiting !== null) {
    busy = metrics.requestsRunning + metrics.requestsWaiting;
  } else if (health.busy !== null) {
    busy = health.busy;
  }
  if (busy === null) return { ...NULL_LLAMA_SLOTS };

  const total = health.maxBatchSize ?? metrics?.lanes ?? parallel;
  if (!Number.isSafeInteger(total) || total <= 0) return { ...NULL_LLAMA_SLOTS };

  return {
    llamaSlotsTotal: total,
    llamaSlotsBusy: busy,
    llamaSlotFree: busy < total,
  };
}

interface LlamaProbeTargets {
  primaryUrl: string;
  companionKind?: "metrics" | "health";
  companionUrl?: string;
}

function resolveLlamaProbeTargets(rawUrl: string): LlamaProbeTargets | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;

  if (parsed.pathname === "" || parsed.pathname === "/") {
    const health = new URL(parsed.toString());
    health.pathname = "/health";
    const metrics = new URL(parsed.toString());
    metrics.pathname = "/metrics";
    return {
      primaryUrl: health.toString(),
      companionKind: "metrics",
      companionUrl: metrics.toString(),
    };
  }
  if (parsed.pathname.endsWith("/health")) {
    const metrics = new URL(parsed.toString());
    metrics.pathname = `${parsed.pathname.slice(0, -"/health".length)}/metrics`;
    return {
      primaryUrl: parsed.toString(),
      companionKind: "metrics",
      companionUrl: metrics.toString(),
    };
  }
  if (parsed.pathname.endsWith("/metrics")) {
    const health = new URL(parsed.toString());
    health.pathname = `${parsed.pathname.slice(0, -"/metrics".length)}/health`;
    return {
      primaryUrl: parsed.toString(),
      companionKind: "health",
      companionUrl: health.toString(),
    };
  }
  return { primaryUrl: parsed.toString() };
}

async function fetchBoundedProbeText(url: string, allowMissing = false): Promise<string | null | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LLAMA_PROBE_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return allowMissing && response.status === 404 ? undefined : null;
    }
    if (!response.body) return "";
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_LLAMA_PROBE_BYTES) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function probeLlamaSlots(): Promise<{
  llamaParallel: number;
  llamaSlotsTotal: number | null;
  llamaSlotsBusy: number | null;
  llamaSlotFree: boolean | null;
}> {
  const parallelOverride = envNumber("LLM_ROUTER_LLAMA_PARALLEL");
  const hasExplicitParallel =
    parallelOverride !== undefined && parallelOverride !== null && parallelOverride > 0;
  const parallel = hasExplicitParallel ? parallelOverride : 2;
  const override = process.env["LLM_ROUTER_LLAMA_SLOTS_BUSY"];
  if (override !== undefined) {
    if (override === "unknown") {
      return { llamaParallel: parallel, ...NULL_LLAMA_SLOTS };
    }
    if (/^\d+$/.test(override)) {
      const busy = Number(override);
      return {
        llamaParallel: parallel,
        llamaSlotsTotal: parallel,
        llamaSlotsBusy: busy,
        llamaSlotFree: busy < parallel,
      };
    }
  }
  const url = llamaSlotsUrl();
  if (!url) {
    return { llamaParallel: parallel, ...NULL_LLAMA_SLOTS };
  }
  const targets = resolveLlamaProbeTargets(url);
  if (!targets) {
    return { llamaParallel: parallel, ...NULL_LLAMA_SLOTS };
  }
  const [primaryBody, companionBody] = await Promise.all([
    fetchBoundedProbeText(targets.primaryUrl, targets.companionKind === "health"),
    targets.companionUrl ? fetchBoundedProbeText(targets.companionUrl, targets.companionKind === "metrics") : Promise.resolve(undefined),
  ]);
  if (primaryBody === null || companionBody === null) {
    return { llamaParallel: parallel, ...NULL_LLAMA_SLOTS };
  }

  let folded: FoldedLlamaSlots;
  if (targets.companionKind === "health") {
    if (companionBody === undefined) return { llamaParallel: parallel, ...NULL_LLAMA_SLOTS };
    let healthPayload: unknown;
    try {
      healthPayload = JSON.parse(companionBody);
    } catch {
      return { llamaParallel: parallel, ...NULL_LLAMA_SLOTS };
    }
    if (Array.isArray(healthPayload)) return { llamaParallel: parallel, ...NULL_LLAMA_SLOTS };
    folded = foldLlamaSlots(parallel, healthPayload, primaryBody);
  } else {
    if (!primaryBody) return { llamaParallel: parallel, ...NULL_LLAMA_SLOTS };
    let parsedPrimary: unknown;
    try {
      parsedPrimary = JSON.parse(primaryBody);
    } catch {
      return { llamaParallel: parallel, ...NULL_LLAMA_SLOTS };
    }
    if (targets.companionUrl && Array.isArray(parsedPrimary)) {
      return { llamaParallel: parallel, ...NULL_LLAMA_SLOTS };
    }
    folded = foldLlamaSlots(parallel, parsedPrimary, companionBody);
  }

  return {
    llamaParallel: hasExplicitParallel ? parallel : (folded.llamaSlotsTotal ?? parallel),
    ...folded,
  };
}

const PS_FIELDS = ["-A", "-o", "pid=,ppid=,rss=,stat=,time=,comm="];
const PS_ARGS = ["-A", "-o", "pid=,args="];

async function sampleLater() {
  await delay(250);
  const [comm, argv] = await Promise.all([runText("ps", PS_FIELDS), runText("ps", PS_ARGS)]);
  return { comm, argv };
}

async function probeProcesses(fixture: Partial<MachineGauges> | null) {
  const commFile = process.env.LLM_ROUTER_MACHINE_PS_COMM;
  const argvFile = process.env.LLM_ROUTER_MACHINE_PS_ARGV;
  const replay = !!commFile && !!argvFile;
  const pinned = fixture?.agents ?? envNumber("LLM_ROUTER_FLEET_AGENTS");
  let suiteCount = fixture?.suiteCount ?? envNumber("LLM_ROUTER_SUITE_COUNT") ?? null;
  let suiteSlotFree = fixture?.suiteSlotFree ?? envBool("LLM_ROUTER_SUITE_SLOT") ?? null;
  if (fixture?.suiteSlotFree != null && fixture.suiteCount == null) suiteCount = null;

  // Replayed process tables belong to another moment or host. Never join
  // their PIDs to local Orca sessions or mix in the fixture's worker counts.
  const needWorkers = replay || pinned == null;
  const needSuites = suiteCount === null && suiteSlotFree === null;
  let workers: WorkerGauges = {
    agents: pinned ?? null,
    roots: fixture?.roots,
    totalAgents: fixture?.totalAgents ?? null,
    idleAgents: fixture?.idleAgents ?? null,
    idleByAdapter: fixture?.idleByAdapter ?? null,
    excludedHelpers: fixture?.excludedHelpers ?? null,
  };
  if (needWorkers || needSuites) {
    const comm = replay ? readProc(commFile) : await runText("ps", PS_FIELDS);
    const sample = needWorkers && !replay && comm !== null;
    const [argv, later, orca] = await Promise.all([
      replay ? readProc(argvFile) : runText("ps", PS_ARGS),
      sample ? sampleLater() : null,
      sample && /\borca[- ]/i.test(comm) ? readOrcaActivity() : undefined,
    ]);
    const exclude = replay ? new Set<number>() : processTreePids(comm, process.pid);
    if (needWorkers) {
      const { agents, roots, totalAgents, idleAgents, idleByAdapter, excludedHelpers } =
        readFleet(comm, argv, exclude, later?.comm, orca, later?.argv);
      workers = { agents, roots: roots ?? undefined, totalAgents, idleAgents, idleByAdapter, excludedHelpers };
    }
    if (needSuites) {
      suiteCount = countSuiteRoots(comm, argv, exclude);
      suiteSlotFree = suiteCount === null ? null : suiteCount === 0;
    }
  }
  return { ...workers, suiteCount, suiteSlotFree };
}

export type LlamaGauges = Pick<MachineGauges,
  "llamaParallel" | "llamaSlotsTotal" | "llamaSlotsBusy" | "llamaSlotFree">;

export async function measureLlamaSlots(fixture = readMachineFixture()): Promise<LlamaGauges> {
  const llama = await probeLlamaSlots();
  return {
    llamaParallel: fixture?.llamaParallel ?? llama.llamaParallel,
    llamaSlotsTotal: fixture?.llamaSlotsTotal ?? llama.llamaSlotsTotal,
    llamaSlotsBusy: fixture?.llamaSlotsBusy ?? llama.llamaSlotsBusy,
    llamaSlotFree: fixture?.llamaSlotFree ?? llama.llamaSlotFree,
  };
}

/** Measure independent signals concurrently and keep each worker reading intact. */
export async function measureMachine(): Promise<MachineGauges> {
  const fixture = readMachineFixture();
  const [processes, loadPerCore, memoryFreePct, memoryPressure, swap, llama] = await Promise.all([
    probeProcesses(fixture),
    fixture?.loadPerCore ?? probeLoadPerCore(),
    fixture?.memoryFreePct ?? probeMemoryFreePct(),
    fixture?.memoryPressure ?? probeMemoryPressure(),
    fixture?.swapUsedPct != null && fixture.swapouts != null
      ? { swapUsedPct: fixture.swapUsedPct, swapouts: fixture.swapouts }
      : probeSwap(),
    measureLlamaSlots(fixture),
  ]);
  return {
    ...processes, loadPerCore, memoryFreePct, memoryPressure,
    swapUsedPct: fixture?.swapUsedPct ?? swap.swapUsedPct,
    swapouts: fixture?.swapouts ?? swap.swapouts,
    ...llama,
  };
}
