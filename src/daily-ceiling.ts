import { closeSync, existsSync, fstatSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { loadEffectivePolicy, stateDir } from "./policy/index.js";
import { resolveLaneCandidates } from "./policy/resolve.js";
import type {
  AdmissionHold,
  AfterExpiryOverrides,
  Candidate,
  DailyAccountSettings,
  DailyQuotaCeilingSettings,
  Difficulty,
  DifficultyLane,
  Kind,
  Policy,
  ProjectRouting,
  RoutingSettings,
  Seat,
} from "./policy/types.js";
import type { QuotaRead, QuotaWindow } from "./selector.js";
import { candidatePoolName, loadUsage } from "./usage.js";

/**
 * The December subscription daily quota ceiling: at most `maxDailyPercent`
 * percent of a subscription's fixed-reset cycle may burn in one calendar day
 * of the ceiling's IANA timezone (Europe/Bucharest), aggregated across every
 * telemetry alias of a canonical account, serialized across processes by an
 * exclusive lockfile ledger, and reconciled after the work finishes.
 *
 * Fail-closed doctrine throughout: rolling windows are never a daily
 * denominator, unbounded telemetry is refused, missing day-start baselines
 * refuse rather than assume zero, and stale telemetry refuses rather than
 * guessing. Reservations and reconciled floors never silently expire:
 * an unreconciled hold keeps costing budget until a fresh post-completion
 * telemetry read resolves it.
 */

// ---------------------------------------------------------------------------
// Ledger state
// ---------------------------------------------------------------------------

export interface LedgerSegment {
  /** resetsAt (epoch seconds) of the cycle this segment observes. */
  resetsAt: number;
  /** The usedPct observed for this cycle when it was first seen today. */
  baseline: number;
  /** The highest usedPct observed for this cycle today. */
  peak: number;
  /**
   * True when `baseline` is a verified day-start level (the cycle began today
   * or mid-day). A case-4 first observation is NOT verified: its recorded
   * level is an assumed day-start bound, so its burn counts the observed peak
   * in full until a verified baseline exists (CodeRabbit CR-H/10). Optional
   * for ledgers written before the flag existed; absent means unverified.
   */
  verifiedBaseline?: boolean;
}

export interface LedgerWindowDay {
  segments: LedgerSegment[];
}

export interface LedgerAccountDay {
  /** Minimum proven daily usage from reconciliation; never decreased. */
  floor: number;
  windows: Record<string, LedgerWindowDay>;
}

export type ReservationStatus = "active" | "reconciled" | "cancelled" | "reconcile_pending";

export interface LedgerReservation {
  reservationId: string;
  accountId: string;
  dayKey: string;
  /** resetsAt of the cycle the reservation was charged against. */
  resetsAt?: number;
  provider: string;
  harness: string;
  model?: string;
  taskId?: string;
  reservedPercent: number;
  /** windowId -> usedPct observed when the reservation was created. */
  windowSnapshotsAtStart: Record<string, number>;
  createdAt: number;
  finishedAt?: number;
  expiresAt: number;
  status: ReservationStatus;
}

export interface DailyLedger {
  version: 1;
  days: Record<string, Record<string, LedgerAccountDay>>;
  reservations: Record<string, LedgerReservation>;
}

export function ledgerPath(): string {
  return join(stateDir(), "daily-quota-ledger.json");
}

function lockPath(): string {
  return join(stateDir(), "daily-quota.lock");
}

export function emptyLedger(): DailyLedger {
  return { version: 1, days: {}, reservations: {} };
}

export function loadLedger(path: string = ledgerPath()): DailyLedger {
  if (!existsSync(path)) return emptyLedger();
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`daily quota ledger is unreadable or malformed: ${path}`);
  }
  const state = parsed as Partial<DailyLedger>;
  if (!state || state.version !== 1 || !state.days || !state.reservations) {
    throw new Error("daily quota ledger has an unsupported or malformed schema");
  }
  return state as DailyLedger;
}

/** Atomic temp-file + rename write, mode 0600. */
export function saveLedger(ledger: DailyLedger, path: string = ledgerPath()): void {
  mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
  const temp = `${path}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(temp, `${JSON.stringify(ledger, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temp, path);
}

const LOCK_BUSY_MS = 5000;
const LOCK_STALE_MS = 60_000;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

type LockOwnerState = "alive" | "dead" | "unknown";

function lockOwnerState(path: string): LockOwnerState {
  let owner: number;
  try {
    owner = Number(JSON.parse(readFileSync(path, "utf8"))["pid"]);
  } catch {
    return "unknown";
  }
  if (!Number.isInteger(owner) || owner <= 1) return "unknown";
  try {
    process.kill(owner, 0);
    return "alive";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
  }
}

/**
 * Move the lockfile at `path` aside and remove it only when the moved lock is
 * provably the inspected one (same device/inode). A lock replaced under the
 * inspection — a successor acquired after the inspected owner released — is
 * restored to the pathname when free and otherwise kept in a uniquely named
 * trash file; a reclamation can never remove a successor's lock (CodeRabbit
 * CR-H/4). Returns whether the inspected lock itself was removed.
 */
export function reclaimLockFile(path: string, inspected: { dev: number; ino: number }): boolean {
  const trash = `${path}.stale.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    renameSync(path, trash);
  } catch {
    // The pathname is gone or unmovable: nothing to reclaim, never unlink
    // blindly.
    return false;
  }
  let moved: { dev: number; ino: number };
  try {
    const trashFd = openSync(trash, "r");
    try {
      const st = fstatSync(trashFd);
      moved = { dev: st.dev, ino: st.ino };
    } finally {
      closeSync(trashFd);
    }
  } catch {
    // The moved lock is unreadable: its content cannot belong to a healthy
    // writer (a live owner's lock is readable JSON) and it was inspected as
    // stale, so the orphaned content is dropped.
    rmSync(trash, { force: true });
    return true;
  }
  if (moved.dev === inspected.dev && moved.ino === inspected.ino) {
    rmSync(trash, { force: true });
    return true;
  }
  // The pathname moved a different lock (a successor acquired after the
  // inspected owner released): restore it when the pathname is free.
  // link+unlink is an atomic create-if-absent, so a lock created in the
  // meantime is never clobbered.
  try {
    linkSync(trash, path);
    unlinkSync(trash);
  } catch {
    // Path occupied: the displaced lock stays in the trash as an audit
    // artifact; its holder still owns the inode and releases by identity.
  }
  return false;
}

/**
 * Release the lock the caller holds: move it aside and remove it only when
 * the moved lock is still the caller's own (same device/inode and owner
 * token). Anything else found at the pathname — a successor's lock or a
 * tampered file — is restored when the pathname is free and never removed
 * (CodeRabbit CR-H/4, P3-8).
 */
export function releaseOwnLock(path: string, fd: number, ownerToken: string): void {
  let mine: { dev: number; ino: number };
  try {
    const st = fstatSync(fd);
    mine = { dev: st.dev, ino: st.ino };
  } catch {
    return; // the fd is unusable: never unlink blindly
  }
  const trash = `${path}.release.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    renameSync(path, trash);
  } catch {
    // The pathname is gone or unmovable: the lock is already out of the way.
    return;
  }
  let moved: { dev: number; ino: number };
  let token: unknown;
  try {
    const trashFd = openSync(trash, "r");
    try {
      const st = fstatSync(trashFd);
      moved = { dev: st.dev, ino: st.ino };
      token = (JSON.parse(readFileSync(trash, "utf8")) as { token?: unknown }).token;
    } finally {
      closeSync(trashFd);
    }
  } catch {
    // Unreadable moved lock: leave the artifact rather than remove blind.
    return;
  }
  if (moved.dev === mine.dev && moved.ino === mine.ino && token === ownerToken) {
    rmSync(trash, { force: true });
    return;
  }
  // Not provably the caller's lock (a successor acquired it, or the file was
  // tampered with): restore it when the pathname is free, never remove it.
  try {
    linkSync(trash, path);
    unlinkSync(trash);
  } catch {
    // Path occupied: the displaced lock stays in the trash as an audit
    // artifact; its holder still owns the inode and releases by identity.
  }
}

/**
 * Drop a stale lockfile. A live owner is never reclaimed on age alone (CodeRabbit
 * CR-H/7): a critical section can legitimately outlive the stale window, and
 * taking the path from under it would run two writers over one ledger — waiters
 * fail closed at the busy deadline instead. A provably dead owner is reclaimed
 * at once; an unreadable or invalid lock has no provable owner and is reclaimed
 * only once it is too old to belong to a fresh writer.
 */
function stealStaleLock(path: string): boolean {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch {
    return false;
  }
  const state = lockOwnerState(path);
  if (state === "alive") return false;
  if (state === "unknown" && Date.now() - st.mtimeMs <= LOCK_STALE_MS) return false;
  return reclaimLockFile(path, { dev: st.dev, ino: st.ino });
}

/**
 * Serialize ledger mutations with an exclusive O_CREAT|O_EXCL lockfile at
 * `${stateDir}/daily-quota.lock`, with retry/backoff and stale-lock recovery.
 */
export function withLedgerLock<T>(fn: () => T): T {
  mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
  const path = lockPath();
  const deadline = Date.now() + LOCK_BUSY_MS;
  let fd: number;
  for (;;) {
    try {
      fd = openSync(path, "wx");
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (stealStaleLock(path)) continue;
      if (Date.now() >= deadline) {
        throw new Error("daily quota ledger lock remained busy for 5 seconds", { cause: error });
      }
      sleep(25);
    }
  }
  const ownerToken = randomBytes(12).toString("hex");
  try {
    const owner = `${JSON.stringify({ pid: process.pid, token: ownerToken, at: Date.now() })}\n`;
    writeSync(fd as number, owner);
    return fn();
  } finally {
    try {
      releaseOwnLock(path, fd as number, ownerToken);
    } finally {
      closeSync(fd as number);
    }
  }
}

// ---------------------------------------------------------------------------
// DST-safe calendar day
// ---------------------------------------------------------------------------

const dayFormats = new Map<string, Intl.DateTimeFormat>();

function dayFormat(timezone: string): Intl.DateTimeFormat {
  let format = dayFormats.get(timezone);
  if (!format) {
    // en-CA formats as YYYY-MM-DD.
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dayFormats.set(timezone, format);
  }
  return format;
}

/** The `YYYY-MM-DD` calendar day of an epoch second in `timezone` (DST-safe). */
export function dayKeyFor(epochSeconds: number, timezone: string): string {
  return dayFormat(timezone).format(new Date(epochSeconds * 1000));
}

function offsetSeconds(epochMs: number, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(epochMs));
  const get = (type: string): number => Number(parts.find((part) => part.type === type)?.value ?? 0);
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24,
    get("minute"),
    get("second"),
  );
  return Math.round((asUtc - epochMs) / 1000);
}

/** The exact UTC epoch second of local midnight for a dayKey in `timezone`. */
export function dayStartUtc(dayKey: string, timezone: string): number {
  const midnightUtc = Date.parse(`${dayKey}T00:00:00Z`) / 1000;
  let epoch = midnightUtc;
  for (let index = 0; index < 3; index++) {
    epoch = midnightUtc - offsetSeconds(epoch * 1000, timezone);
  }
  return epoch;
}

// ---------------------------------------------------------------------------
// Ceiling activation, expiry overrides
// ---------------------------------------------------------------------------

export function ceilingActive(ceiling: DailyQuotaCeilingSettings, dayKey: string): boolean {
  if (ceiling.effectiveFrom !== undefined && dayKey < ceiling.effectiveFrom) return false;
  return dayKey <= ceiling.effectiveThrough;
}

/**
 * Apply `afterExpiry` overrides to a clone of the policy when and only when
 * the ceiling is enabled and `dayKey > effectiveThrough` — never before the
 * cap has ever been enforced (days before `effectiveFrom` are also
 * `<= effectiveThrough`, since validation keeps the window ordered), and
 * never for a disabled ceiling. The policy is returned unchanged in every
 * other case.
 */
export function applyAfterExpiry(policy: Policy, now: number): Policy {
  const ceiling = policy.dailyQuotaCeiling;
  if (!ceiling || !ceiling.enabled || ceiling.onExpiry !== "revert-policy" || !ceiling.afterExpiry) return policy;
  if (typeof ceiling.effectiveThrough !== "string") return policy;
  const dayKey = dayKeyFor(now, ceiling.timezone);
  if (dayKey <= ceiling.effectiveThrough) return policy;
  return applyOverrides(policy, ceiling.afterExpiry);
}

function applyOverrides(policy: Policy, overrides: AfterExpiryOverrides): Policy {
  const next: Policy = { ...policy };
  if (overrides.routing) {
    next.routing = { ...policy.routing, ...overrides.routing } as RoutingSettings;
  }
  if (overrides.projects) {
    next.projects = { ...(policy.projects ?? {}), ...overrides.projects } as Record<string, ProjectRouting>;
  }
  return next;
}

// ---------------------------------------------------------------------------
// Canonical accounts and telemetry aggregation
// ---------------------------------------------------------------------------

export interface CanonicalAccount {
  id: string;
  settings: DailyAccountSettings;
}

export function canonicalAccount(policy: Policy, providerName: string): CanonicalAccount | null {
  const ceiling = policy.dailyQuotaCeiling;
  // Identity resolution must not depend on cap enablement: account-targeted
  // admission holds stay effective while enabled is false (the quota gate
  // keeps its own enablement guard before it ever looks an account up).
  if (!ceiling) return null;
  for (const [id, settings] of Object.entries(ceiling.accounts)) {
    if (providerName === settings.provider || (settings.aliases ?? []).includes(providerName)) {
      return { id, settings };
    }
  }
  return null;
}

const ROLLING_ID_RE = /(session|rolling|5h)/i;

/** A rolling window (5h session, drifting reset) is never a daily denominator. */
export function isRollingWindow(window: QuotaWindow): boolean {
  if (typeof window.windowSeconds === "number") return window.windowSeconds <= 21_600;
  return ROLLING_ID_RE.test(window.id ?? "");
}

function usedPercent(window: QuotaWindow): number | null {
  if (typeof window.percentUsed === "number") return window.percentUsed;
  if (typeof window.percentRemaining === "number") return 100 - window.percentRemaining;
  return null;
}

export interface AccountTelemetry {
  /** Fresh rows matching the account, in telemetry order. */
  rows: Array<Record<string, unknown> & { provider: string; windows?: QuotaWindow[] }>;
  refusal: { code: string; detail: string } | null;
}

/**
 * Collect the fresh telemetry rows of one canonical account. Fresh
 * (openusage or account-specific) rows are preferred; stale shadowed rows are
 * ignored the moment a fresh row exists, and are never allowed to lower the
 * strictest reading. If every row is stale, auth-required, or there are no
 * rows at all, the refusal fails closed.
 */
export function collectAccountTelemetry(
  account: CanonicalAccount,
  quota: QuotaRead,
): AccountTelemetry {
  if (!quota.available) {
    return { rows: [], refusal: { code: "telemetry_unavailable", detail: "quota telemetry unavailable" } };
  }
  const identities = [account.settings.provider, ...(account.settings.aliases ?? [])];
  const rows = quota.data.providers.filter(
    (row): row is Record<string, unknown> & { provider: string; windows?: QuotaWindow[] } =>
      row !== null && typeof row === "object" && identities.includes((row as { provider?: string }).provider ?? ""),
  );
  if (rows.length === 0) {
    return {
      rows: [],
      refusal: {
        code: "telemetry_unavailable",
        detail: `no telemetry row matches ${identities.join(" or ")}`,
      },
    };
  }
  const fresh = rows.filter(
    (row) =>
      (row["state"] as { status?: string; stale?: boolean } | undefined)?.status === "fresh" &&
      (row["state"] as { stale?: boolean } | undefined)?.stale !== true,
  );
  if (fresh.length === 0) {
    return {
      rows: [],
      refusal: {
        code: "telemetry_stale",
        detail: `every telemetry row for ${identities.join(" or ")} is stale or auth-required`,
      },
    };
  }
  return { rows: fresh, refusal: null };
}

// ---------------------------------------------------------------------------
// Daily measurement
// ---------------------------------------------------------------------------

export interface Measurement {
  /** The strictest measured daily used percent across fresh aliases. */
  measured: number;
  /** The window id the strictest reading came from, when there is one. */
  denominator: string | null;
  /** Strictest rolling-window remaining percent (secondary availability guard). */
  rollingRemaining: number | null;
  refusal: { code: string; detail: string } | null;
  /** usedPct per window id observed this call (reservation snapshots). */
  snapshots: Record<string, number>;
}

function ensureDay(ledger: DailyLedger, accountId: string, dayKey: string): LedgerAccountDay {
  const days = (ledger.days[accountId] ??= {});
  return (days[dayKey] ??= { floor: 0, windows: {} });
}

/**
 * A cycle's proven daily burn: the observed delta over its first-seen
 * baseline, never less than the baseline itself (the conservative upper
 * bound — the level first seen today already counts as today's burn).
 */
function segmentBurn(segment: LedgerSegment): number {
  if (segment.verifiedBaseline !== true) {
    // An unverified baseline (a case-4 first observation): the recorded level
    // is an assumed day-start bound, not a verified one, so the observed peak
    // counts in full against the day (CodeRabbit CR-H/10).
    return Math.max(segment.baseline, segment.peak);
  }
  return Math.max(segment.baseline, Math.max(0, segment.peak - segment.baseline));
}

function priorBurned(segments: LedgerSegment[], except?: LedgerSegment): number {
  return segments.reduce(
    (sum, segment) => (segment === except ? sum : sum + segmentBurn(segment)),
    0,
  );
}

function fixedWindows(rows: AccountTelemetry["rows"]): Array<{ window: QuotaWindow; row: string }> {
  const found: Array<{ window: QuotaWindow; row: string }> = [];
  for (const row of rows) {
    for (const window of row.windows ?? []) {
      if (!window || isRollingWindow(window)) continue;
      if (typeof window.windowSeconds !== "number" || window.windowSeconds < 86_400) continue;
      const resetsAt = Date.parse(window.resetsAt ?? "");
      if (!Number.isFinite(resetsAt)) continue;
      if (usedPercent(window) === null) continue;
      found.push({ window, row: row.provider });
    }
  }
  return found;
}

function rollingWindows(rows: AccountTelemetry["rows"]): QuotaWindow[] {
  const found: QuotaWindow[] = [];
  for (const row of rows) {
    for (const window of row.windows ?? []) {
      if (window && isRollingWindow(window) && typeof window.percentRemaining === "number") {
        found.push(window);
      }
    }
  }
  return found;
}

function unboundedRefusal(rows: AccountTelemetry["rows"], account: CanonicalAccount): string | null {
  if (account.settings.allowUnbounded) return null;
  for (const row of rows) {
    if ((row["credits"] as { unlimited?: boolean } | undefined)?.unlimited === true) return "credits.unlimited";
    if ((row["extraUsage"] as { unlimited?: boolean } | undefined)?.unlimited === true) return "extraUsage.unlimited";
    const onDemand = row["onDemand"] as { used?: number; unlimited?: boolean } | undefined;
    if (onDemand?.unlimited === true) return "onDemand.unlimited";
    if (typeof onDemand?.used === "number" && onDemand.used > 0) return "onDemand.used";
  }
  return null;
}

/**
 * Measure one canonical account's daily usage against the ledger, recording
 * the observed cycle segments so later reads in the same day measure deltas
 * instead of totals. Case rules:
 *
 * 1. windowStart >= dayStart (whole window is today): usedPct is exact.
 * 2. window starts before today with a verified baseline for this cycle:
 *    prior segments + (usedPct - baseline).
 * 3. a mid-day reset (resetsAt advanced): prior cycles' burn plus the new
 *    cycle's usedPct, so a reset can never hide >cap in one day.
 * 4. window starts before today with no baseline: usedPct is a conservative
 *    upper bound when it is provably <= cap; otherwise refuse
 *    `daily_baseline_unmeasured` (never assume pre-observation usage is zero).
 */
export function measureAccountDaily(params: {
  account: CanonicalAccount;
  telemetry: AccountTelemetry;
  dayKey: string;
  dayStart: number;
  ledger: DailyLedger;
  effectiveMax: number;
}): Measurement {
  const { account, telemetry, dayKey, dayStart, ledger, effectiveMax } = params;
  if (telemetry.refusal) {
    return { measured: 0, denominator: null, rollingRemaining: null, refusal: telemetry.refusal, snapshots: {} };
  }
  const unbounded = unboundedRefusal(telemetry.rows, account);
  if (unbounded) {
    return {
      measured: 0,
      denominator: null,
      rollingRemaining: null,
      refusal: { code: "quota_unbounded", detail: `${unbounded}: the account is not metered` },
      snapshots: {},
    };
  }

  const day = ensureDay(ledger, account.id, dayKey);
  const fixed = fixedWindows(telemetry.rows);
  const rolling = rollingWindows(telemetry.rows);
  const rollingRemaining = rolling.length
    ? Math.min(...rolling.map((window) => window.percentRemaining as number))
    : null;

  if (fixed.length === 0) {
    if (account.settings.allowRollingOnly === true && rolling.length > 0) {
      // Operator-accepted imprecision: the rolling percentage is a proxy bound.
      let measured = 0;
      const snapshots: Record<string, number> = {};
      for (const window of rolling) {
        const used = usedPercent(window) as number;
        measured = Math.max(measured, used);
        snapshots[window.id ?? "rolling"] = used;
      }
      return { measured, denominator: "rolling-proxy", rollingRemaining, refusal: null, snapshots };
    }
    return {
      measured: 0,
      denominator: null,
      rollingRemaining,
      refusal: {
        code: "rolling_window_unsupported",
        detail:
          "the account exposes no fixed-reset cycle window (windowSeconds >= 86400) to measure a daily denominator from",
      },
      snapshots: {},
    };
  }

  // Group by cycle (resetsAt): aliases of one account report the same cycle
  // under one window id, and the strictest fresh reading across aliases wins.
  const cycles = new Map<number, { window: QuotaWindow; usedPct: number }>();
  for (const { window } of fixed) {
    const resetsAt = Math.floor(Date.parse(window.resetsAt as string) / 1000);
    const usedPct = usedPercent(window) as number;
    const existing = cycles.get(resetsAt);
    if (existing === undefined || usedPct > existing.usedPct) {
      cycles.set(resetsAt, { window, usedPct });
    }
  }

  let measured = 0;
  let denominator: string | null = null;
  const snapshots: Record<string, number> = {};
  for (const { window, usedPct } of cycles.values()) {
    const id = window.id ?? "window";
    const resetsAt = Math.floor(Date.parse(window.resetsAt as string) / 1000);
    const windowSeconds = window.windowSeconds as number;
    snapshots[id] = Math.max(snapshots[id] ?? 0, usedPct);
    const windowStart = resetsAt - windowSeconds;
    const windowDay = (day.windows[id] ??= { segments: [] });
    let candidate: number;
    const segment = windowDay.segments.find((item) => item.resetsAt === resetsAt);
    if (segment) {
      // Case 2: verified baseline for this cycle today.
      segment.peak = Math.max(segment.peak, usedPct);
      candidate = priorBurned(windowDay.segments, segment) + segmentBurn(segment);
    } else if (windowDay.segments.length > 0) {
      // Case 3: mid-day reset; prior cycles' burn plus the new cycle in full.
      candidate = priorBurned(windowDay.segments) + usedPct;
      windowDay.segments.push({ resetsAt, baseline: 0, peak: usedPct, verifiedBaseline: true });
    } else if (windowStart >= dayStart) {
      // Case 1: the whole window is today. Record the cycle like every other
      // path so a later, lower reading cannot erase the observed peak.
      candidate = usedPct;
      windowDay.segments.push({ resetsAt, baseline: 0, peak: usedPct, verifiedBaseline: true });
    } else if (usedPct <= effectiveMax) {
      // Case 4: no baseline, but the reading provably fits under the cap. The
      // recorded level is an assumed day-start bound, NOT a verified one: no
      // flag, so a later, higher reading counts the full peak (CR-H/10).
      candidate = usedPct;
      windowDay.segments.push({ resetsAt, baseline: usedPct, peak: usedPct });
    } else {
      return {
        measured: 0,
        denominator: id,
        rollingRemaining,
        refusal: {
          code: "daily_baseline_unmeasured",
          detail: `${usedPct}% of window ${id} was burned before today's first observation and no day-start baseline exists`,
        },
        snapshots,
      };
    }
    if (candidate > measured) {
      measured = candidate;
      denominator = id;
    }
  }
  return { measured, denominator, rollingRemaining, refusal: null, snapshots };
}

// ---------------------------------------------------------------------------
// The admission gate
// ---------------------------------------------------------------------------

export interface GateRequest {
  policy: Policy;
  quota: QuotaRead;
  profile: { harness: string; provider: string; model?: string; pool?: string };
  now: number;
  difficulty?: Difficulty;
  kind?: Kind;
  seat?: Seat;
  /** Cross-check admission (critic/grader seat or an exclude-family filter). */
  crossCheck?: boolean;
  project?: string;
  /** Persist a reservation when admitted (atomic with the gate). */
  reserve?: boolean;
  taskId?: string;
  /** Override for the rolling-reserve threshold (defaults to routing.reservePercent). */
  reservePercent?: number;
}

export interface GateResult {
  ok: boolean;
  code?: string;
  detail?: string;
  accountId?: string;
  dayKey?: string;
  capActive?: boolean;
  effectiveMax?: number;
  measured?: number;
  effectiveUsed?: number;
  requestedReserve?: number;
  reservation?: LedgerReservation;
}

export function reservationPercent(
  ceiling: DailyQuotaCeilingSettings,
  request: Pick<GateRequest, "difficulty" | "kind" | "seat" | "crossCheck">,
): number {
  const defaults = ceiling.reservationDefaults;
  if (request.crossCheck && defaults.crossCheck !== undefined) return defaults.crossCheck;
  if (request.kind === "review" && defaults.review !== undefined) return defaults.review;
  if (request.difficulty === "easy" && defaults.easy !== undefined) return defaults.easy;
  if (request.difficulty === "medium" && defaults.medium !== undefined) return defaults.medium;
  if (request.difficulty === "hard" && defaults.hard !== undefined) return defaults.hard;
  return defaults.default;
}

/** Reservations that still hold budget: active, pending, or unreconciled-expired. */
export function holdsBudget(reservation: LedgerReservation): boolean {
  return reservation.status === "active" || reservation.status === "reconcile_pending";
}

/**
 * Every open reservation (active or reconcile-pending) for one account and
 * local day. An unreconciled hold keeps costing budget until reconciliation
 * or cancellation releases it — including across a mid-day cycle reset
 * (CodeRabbit CR-H/11): the gate no longer drops pre-reset holds from the sum,
 * so a reset with an outstanding hold cannot admit a second reservation.
 */
function activeReservationsFor(
  ledger: DailyLedger,
  accountId: string,
  dayKey: string,
): LedgerReservation[] {
  return Object.values(ledger.reservations).filter((reservation) => {
    if (
      reservation.accountId !== accountId ||
      reservation.dayKey !== dayKey ||
      reservation.status === "cancelled" ||
      reservation.status === "reconciled"
    ) {
      return false;
    }
    return true;
  });
}

function pruneLedger(ledger: DailyLedger, now: number, timezone: string): void {
  const dayCutoff = dayKeyFor(now - 8 * 86_400, timezone);
  for (const [accountId, days] of Object.entries(ledger.days)) {
    for (const dayKey of Object.keys(days)) {
      if (dayKey < dayCutoff) delete days[dayKey];
    }
    if (Object.keys(days).length === 0) delete ledger.days[accountId];
  }
  const reservationCutoff = now - 30 * 86_400;
  for (const [id, reservation] of Object.entries(ledger.reservations)) {
    const terminalAt = reservation.finishedAt ?? reservation.createdAt;
    if (
      (reservation.status === "cancelled" || reservation.status === "reconciled") &&
      terminalAt < reservationCutoff
    ) {
      delete ledger.reservations[id];
    }
  }
}

/**
 * Expire stale active reservations to reconcile_pending: an active reservation
 * past its TTL can no longer be trusted to close cleanly, so it keeps holding
 * the conservative budget instead of silently vanishing.
 */
function expireStaleReservations(
  ledger: DailyLedger,
  accountId: string,
  dayKey: string,
  now: number,
): number {
  let expired = 0;
  for (const reservation of Object.values(ledger.reservations)) {
    if (
      reservation.accountId === accountId &&
      reservation.dayKey === dayKey &&
      reservation.status === "active" &&
      reservation.expiresAt <= now
    ) {
      reservation.status = "reconcile_pending";
      expired++;
    }
  }
  return expired;
}

/**
 * The atomic daily-ceiling admission gate. When the ceiling is enabled, the
 * day is inside the effective window, and the candidate's provider maps to a
 * managed account, admission requires
 * `max(measured, reconciledFloor) + activeReservations + requestedReserve <=
 * effectiveMax`, fresh fixed-window telemetry, no unbounded rows, and rolling
 * headroom above the reserve. With `reserve` the reservation is persisted in
 * the same critical section, so concurrent admissions can never oversubscribe
 * the day.
 */
export function gateDailyAdmission(request: GateRequest): GateResult {
  const ceiling = request.policy.dailyQuotaCeiling;
  if (!ceiling?.enabled) return { ok: true };
  const dayKey = dayKeyFor(request.now, ceiling.timezone);
  const account = canonicalAccount(request.policy, request.profile.provider);
  if (!account) return { ok: true, dayKey, capActive: false };
  const active = ceilingActive(ceiling, dayKey);
  if (!active) return { ok: true, dayKey, capActive: false, accountId: account.id };

  const project = request.project;
  if (project) {
    if ((account.settings.excludeProjects ?? []).includes(project)) {
      return {
        ok: false,
        code: "account_project_excluded",
        detail: `account ${account.id} never serves project ${project}`,
        accountId: account.id,
        dayKey,
        capActive: true,
      };
    }
    const allowed = account.settings.allowedProjects;
    if (allowed && allowed.length > 0 && !allowed.includes(project)) {
      return {
        ok: false,
        code: "account_project_not_allowed",
        detail: `account ${account.id} only serves ${allowed.join(", ")}`,
        accountId: account.id,
        dayKey,
        capActive: true,
      };
    }
  }

  // A live usage-axi document can carry an old generatedAt while its rows
  // still say fresh, and orca-guard reserves without the selector's readiness
  // check. Enforce the effective age limit here so the gate never measures or
  // reserves on a stale document (same skew window as providerReadiness).
  if (request.quota.available) {
    const generated = Date.parse(request.quota.data.generatedAt ?? "");
    const maxAgeSeconds = request.policy.routing.telemetryMaxAgeSeconds;
    const ageSeconds = Number.isFinite(generated)
      ? request.now - Math.floor(generated / 1000)
      : Number.POSITIVE_INFINITY;
    if (ageSeconds < -60 || ageSeconds > maxAgeSeconds) {
      return {
        ok: false,
        code: "telemetry_stale",
        detail: !Number.isFinite(generated)
          ? "quota telemetry document has no usable generatedAt timestamp"
          : ageSeconds < -60
            ? `quota telemetry document is stamped in the future (${ageSeconds}s relative to now)`
            : `quota telemetry document is stale (generated ${ageSeconds}s ago; limit ${maxAgeSeconds}s)`,
        accountId: account.id,
        dayKey,
        capActive: true,
      };
    }
  }

  return withLedgerLock(() => {
    const ledger = loadLedger();
    pruneLedger(ledger, request.now, ceiling.timezone);
    const dayStart = dayStartUtc(dayKey, ceiling.timezone);
    const telemetry = collectAccountTelemetry(account, request.quota);
    const effectiveMax = account.settings.maxDailyPercent ?? ceiling.maxDailyPercent;
    // Measure on a working copy: a refused gate never persists the observed
    // baselines, so a later, lower reading is measured fresh.
    expireStaleReservations(ledger, account.id, dayKey, request.now);
    const work = structuredClone(ledger);
    const measurement = measureAccountDaily({
      account,
      telemetry,
      dayKey,
      dayStart,
      ledger: work,
      effectiveMax,
    });
    if (measurement.refusal) {
      saveLedger(ledger);
      return {
        ok: false,
        code: measurement.refusal.code,
        detail: measurement.refusal.detail,
        accountId: account.id,
        dayKey,
        capActive: true,
      };
    }
    if (measurement.rollingRemaining !== null) {
      const reservePercent = request.reservePercent ?? request.policy.routing.reservePercent;
      if (measurement.rollingRemaining <= reservePercent) {
        saveLedger(ledger);
        return {
          ok: false,
          code: "rolling_reserve_exhausted",
          detail: `rolling window headroom ${measurement.rollingRemaining}% is at or below ${reservePercent}% reserve`,
          accountId: account.id,
          dayKey,
          capActive: true,
        };
      }
    }

    const requestedReserve = reservationPercent(ceiling, request);
    const day = ensureDay(work, account.id, dayKey);
    const currentResetsAt = Object.values(day.windows)
      .flatMap((windowDay) => windowDay.segments)
      .reduce((max, segment) => Math.max(max, segment.resetsAt), 0);
    const reservedActive = activeReservationsFor(work, account.id, dayKey)
      .reduce((sum, reservation) => sum + reservation.reservedPercent, 0);
    const floor = day.floor ?? 0;
    const effectiveUsed = Math.max(measurement.measured, floor) + reservedActive;
    if (effectiveUsed + requestedReserve > effectiveMax) {
      saveLedger(ledger);
      return {
        ok: false,
        code: "daily_ceiling_exceeded",
        detail: `daily ceiling ${effectiveMax}% would be exceeded (used ${effectiveUsed}% + reserve ${requestedReserve}%)`,
        accountId: account.id,
        dayKey,
        capActive: true,
        effectiveMax,
        measured: measurement.measured,
        effectiveUsed,
        requestedReserve,
      };
    }

    let reservation: LedgerReservation | undefined;
    if (request.reserve) {
      reservation = {
        reservationId: `res-${randomBytes(8).toString("hex")}`,
        accountId: account.id,
        dayKey,
        ...(currentResetsAt > 0 ? { resetsAt: currentResetsAt } : {}),
        provider: account.settings.provider,
        harness: request.profile.harness,
        ...(request.profile.model ? { model: request.profile.model } : {}),
        ...(request.taskId ? { taskId: request.taskId } : {}),
        reservedPercent: requestedReserve,
        windowSnapshotsAtStart: measurement.snapshots,
        createdAt: request.now,
        expiresAt: request.now + ceiling.reservationTtlSeconds,
        status: "active",
      };
      work.reservations[reservation.reservationId] = reservation;
    }
    saveLedger(work);
    return {
      ok: true,
      accountId: account.id,
      dayKey,
      capActive: true,
      effectiveMax,
      measured: measurement.measured,
      effectiveUsed,
      requestedReserve,
      ...(reservation ? { reservation } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

export interface ReconcileRequest {
  reservationId: string;
  outcome: "ok" | "failed" | "cancelled";
  usageJson?: string;
  maxAgeSeconds?: number;
  now: number;
}

export interface ReconcileResult {
  ok: boolean;
  reservationId: string;
  status: ReservationStatus | "unknown";
  detail?: string;
  foldedFloor?: number;
  deltaPercent?: number;
}

function telemetryTimestampMs(data: Record<string, unknown>): number | null {
  for (const key of ["refreshedAt", "generatedAt"]) {
    const value = data[key];
    if (typeof value === "string") {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return null;
}

/**
 * Reconcile a reservation. `cancelled` releases the hold immediately. For
 * ok/failed, a fresh post-completion telemetry read folds the actual window
 * delta into the account-day floor and marks the reservation reconciled; a
 * stale or missing read keeps a conservative `reconcile_pending` hold — an
 * unreconciled hold is never zeroed without telemetry.
 *
 * The telemetry and policy reads happen OUTSIDE the ledger critical section:
 * a live usage-axi read can run for minutes, and holding the lock that long
 * would let a stale-lock reclaimer take the path from under a live reconcile.
 * The reservation and ledger are re-read under the lock before committing, so
 * a concurrent cancellation or completion wins.
 */
export function reconcileReservation(request: ReconcileRequest): ReconcileResult {
  const maxAge = request.maxAgeSeconds ?? 300;
  const quota = loadUsage({
    ...(request.usageJson ? { usageJson: request.usageJson } : {}),
    ...(request.maxAgeSeconds !== undefined ? { maxAgeSeconds: request.maxAgeSeconds } : {}),
    now: request.now,
  });
  const policyRead = loadEffectivePolicy();
  const policy = policyRead.ok ? applyAfterExpiry(policyRead.policy, request.now) : undefined;

  return withLedgerLock(() => {
    const ledger = loadLedger();
    const reservation = ledger.reservations[request.reservationId];
    if (!reservation) {
      return { ok: false, reservationId: request.reservationId, status: "unknown", detail: "unknown reservation id" };
    }
    if (reservation.status === "cancelled" && request.outcome !== "cancelled") {
      return {
        ok: false,
        reservationId: reservation.reservationId,
        status: "cancelled",
        detail: "cancelled reservation cannot be reconciled",
      };
    }
    // A repeated completion call must not reopen a reconciled reservation:
    // the floor already holds its burn, and re-entering the pending branch
    // would count the hold a second time on top of it.
    if (reservation.status === "reconciled" && request.outcome !== "cancelled") {
      return {
        ok: true,
        reservationId: reservation.reservationId,
        status: "reconciled",
        detail: "reservation already reconciled; repeated completion call ignored",
      };
    }
    if (request.outcome === "cancelled") {
      reservation.status = "cancelled";
      reservation.finishedAt = request.now;
      saveLedger(ledger);
      return { ok: true, reservationId: reservation.reservationId, status: "cancelled" };
    }

    // The completion boundary is recorded once: retries keep the first
    // completion time, so a later sample cannot slide the boundary forward.
    if (reservation.finishedAt === undefined) reservation.finishedAt = request.now;
    const completionAt = reservation.finishedAt;
    const day = ledger.days[reservation.accountId]?.[reservation.dayKey];
    const freshEnough =
      quota.available &&
      (() => {
        const stamp = telemetryTimestampMs(quota.data as unknown as Record<string, unknown>);
        if (stamp === null) return false;
        const age = request.now - stamp / 1000;
        // The sample must postdate the recorded completion — it has to show
        // the finished work, not merely be recent — and stay inside the
        // freshness limit.
        return stamp >= completionAt * 1000 && age >= -60 && age <= maxAge;
      })();

    if (!freshEnough || !day) {
      // Conservative: the hold stays on the budget until a fresh read resolves it.
      reservation.status = "reconcile_pending";
      saveLedger(ledger);
      return {
        ok: true,
        reservationId: reservation.reservationId,
        status: "reconcile_pending",
        detail: quota.available
          ? "telemetry predates the reservation finish; hold kept until a fresh read resolves it"
          : "telemetry unavailable; hold kept until a fresh read resolves it",
      };
    }

    // The canonical account mapping is re-derived from the current policy so
    // alias rows (e.g. provider@account) aggregate into the same bucket.
    const policyAccount = policy ? canonicalAccount(policy, reservation.provider) : null;
    const canonical: CanonicalAccount = policyAccount ?? {
      id: reservation.accountId,
      settings: { provider: reservation.provider },
    };
    const telemetry = collectAccountTelemetry(canonical, quota);
    let newFloor = 0;
    // Every tracked window needs a usable current reading. A missing account
    // row or a missing/unreadable window keeps the conservative hold instead
    // of closing the reservation on the start snapshot or on zero evidence.
    let covered = telemetry.refusal === null;
    if (covered) {
      for (const [windowId, snapshot] of Object.entries(reservation.windowSnapshotsAtStart)) {
        let nowUsed: number | null = null;
        for (const row of telemetry.rows) {
          for (const window of row.windows ?? []) {
            if (window?.id !== windowId) continue;
            const used = usedPercent(window);
            if (used !== null && (nowUsed === null || used > nowUsed)) nowUsed = used;
          }
        }
        if (nowUsed === null) {
          covered = false;
          break;
        }
        // The whole observed level counts conservatively as today's burn.
        newFloor = Math.max(newFloor, Math.max(snapshot, nowUsed));
      }
    }
    if (!covered) {
      reservation.status = "reconcile_pending";
      saveLedger(ledger);
      return {
        ok: true,
        reservationId: reservation.reservationId,
        status: "reconcile_pending",
        detail: "telemetry does not cover the reservation's tracked windows; hold kept until a complete sample resolves it",
      };
    }
    const prevFloor = day.floor ?? 0;
    day.floor = Math.max(prevFloor, newFloor);
    reservation.status = "reconciled";
    saveLedger(ledger);
    return {
      ok: true,
      reservationId: reservation.reservationId,
      status: "reconciled",
      foldedFloor: day.floor,
      deltaPercent: Math.max(0, day.floor - prevFloor),
    };
  });
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export interface DailyStatusAccount {
  accountId: string;
  provider: string;
  effectiveMaxPercent: number;
  measuredDailyUsed: number;
  reconciledFloor: number;
  activeReservations: number;
  activeReservedPercent: number;
  expiredReservations: number;
  remainingDailyPercent: number;
  denominatorWindowId: string | null;
  limitations: string[];
}

export interface DailyStatusReport {
  dayKey: string;
  timezone: string;
  effectiveThrough: string;
  dailyCeilingActive: boolean;
  admissionHolds: Array<{ id: string; reason: string; target: AdmissionHold["target"] }>;
  accounts: DailyStatusAccount[];
}

/**
 * Read-only ledger/telemetry status: the Bucharest day, whether the ceiling
 * is active, the active manual holds, and per-account measured usage, holds,
 * and remaining headroom. Never mutates the ledger.
 */
export function dailyStatus(params: {
  policy: Policy;
  quota: QuotaRead;
  now: number;
  usageJson?: string;
  maxAgeSeconds?: number;
}): DailyStatusReport {
  const ceiling = params.policy.dailyQuotaCeiling;
  if (!ceiling) {
    return {
      dayKey: dayKeyFor(params.now, "Europe/Bucharest"),
      timezone: "Europe/Bucharest",
      effectiveThrough: "",
      dailyCeilingActive: false,
      admissionHolds: [],
      accounts: [],
    };
  }
  const dayKey = dayKeyFor(params.now, ceiling.timezone);
  const admissionHolds = Object.entries(params.policy.admissionHolds?.holds ?? {})
    .filter(([, hold]) => hold?.active)
    .map(([id, hold]) => ({ id, reason: hold.reason, target: hold.target }));
  const accounts: DailyStatusAccount[] = [];
  for (const [id, settings] of Object.entries(ceiling.accounts)) {
    const account: CanonicalAccount = { id, settings };
    const telemetry = collectAccountTelemetry(account, params.quota);
    const effectiveMax = settings.maxDailyPercent ?? ceiling.maxDailyPercent;
    let measured = 0;
    let denominator: string | null = null;
    const limitations: string[] = [];
    if (telemetry.refusal) {
      limitations.push(`${telemetry.refusal.code}: ${telemetry.refusal.detail}`);
    } else {
      // Measure on a throwaway clone so status never records baselines.
      const clone: DailyLedger = structuredClone(loadLedger());
      const measurement = measureAccountDaily({
        account,
        telemetry,
        dayKey,
        dayStart: dayStartUtc(dayKey, ceiling.timezone),
        ledger: clone,
        effectiveMax,
      });
      if (measurement.refusal) limitations.push(`${measurement.refusal.code}: ${measurement.refusal.detail}`);
      measured = measurement.measured;
      denominator = measurement.denominator;
      if (measurement.rollingRemaining !== null) {
        limitations.push(`rolling headroom ${measurement.rollingRemaining}% (secondary guard)`);
      }
    }
    const ledger = loadLedger();
    const holds = activeReservationsFor(ledger, id, dayKey); // status counts every open hold
    const activeReserved = holds.reduce((sum, reservation) => sum + reservation.reservedPercent, 0);
    const floor = ledger.days[id]?.[dayKey]?.floor ?? 0;
    const effectiveUsed = Math.max(measured, floor) + activeReserved;
    accounts.push({
      accountId: id,
      provider: settings.provider,
      effectiveMaxPercent: effectiveMax,
      measuredDailyUsed: measured,
      reconciledFloor: floor,
      activeReservations: holds.length,
      activeReservedPercent: activeReserved,
      expiredReservations: holds.filter((r) => r.status === "reconcile_pending" || (r.status === "active" && r.expiresAt <= params.now)).length,
      remainingDailyPercent: Math.max(0, Math.round((effectiveMax - effectiveUsed) * 100) / 100),
      denominatorWindowId: denominator,
      limitations,
    });
  }
  return {
    dayKey,
    timezone: ceiling.timezone,
    effectiveThrough: ceiling.effectiveThrough,
    dailyCeilingActive: ceiling.enabled && ceilingActive(ceiling, dayKey),
    admissionHolds,
    accounts,
  };
}

// ---------------------------------------------------------------------------
// Manual admission holds
// ---------------------------------------------------------------------------

/**
 * The pool a policy candidate would draw on, resolved from the policy's own
 * declarations (candidate groups and every kind lane) rather than from a
 * candidate instance: a hold's pool target must refuse the right lane even
 * when the candidate arrives as a plain profile. Exact (harness, provider,
 * model) match wins; otherwise the (harness, provider) match's pool is used
 * when it is unambiguous, falling back to the pool a raw candidate would
 * derive.
 */
export function candidatePoolFromPolicy(
  policy: Policy,
  harness: string,
  provider: string,
  model?: string,
): string | undefined {
  const allCandidates: Candidate[] = [...Object.values(policy.candidateGroups).flat()];
  for (const kind of Object.values(policy.kinds)) {
    for (const lane of Object.values(kind)) {
      if (lane && typeof lane === "object" && "candidates" in lane) {
        allCandidates.push(...resolveLaneCandidates(policy, lane as DifficultyLane));
      }
    }
  }
  // 1) exact match including model (when model provided)
  if (model !== undefined) {
    const exact = allCandidates.find(
      (c) => c.harness === harness && c.provider === provider && c.model === model,
    );
    if (exact) return candidatePoolName(policy, exact);
  }
  // 2) match by (harness, provider) -> the policy pool only when the match is
  // unambiguous; otherwise derive from the candidate itself, so an unlisted
  // free model keeps its free pool even when a paid pool is declared first.
  const matching = allCandidates.filter((c) => c.harness === harness && c.provider === provider);
  const pools = [...new Set(matching.map((c) => candidatePoolName(policy, c)).filter((p): p is string => Boolean(p)))];
  return pools.length === 1
    ? pools[0]
    : candidatePoolName(policy, { harness, provider, ...(model !== undefined ? { model } : {}) } as Candidate);
}

export interface HoldCandidate {
  harness: string;
  provider: string;
  pool?: string;
}

/**
 * Why a candidate is refused by an active manual hold (`admission_hold:
 * <reason>`), or null. A hold matches when every field set on its target
 * matches the candidate (the canonical account's provider/aliases stand in
 * for the account dimension). Holds are date-independent: noAutoExpiry means
 * they outlive cap rollovers.
 */
export function admissionHoldRefusal(
  policy: Policy,
  candidate: HoldCandidate,
  accountId: string | null,
): string | null {
  const holds = policy.admissionHolds?.holds ?? {};
  const account = canonicalAccount(policy, candidate.provider);
  for (const [id, hold] of Object.entries(holds)) {
    if (!hold?.active) continue;
    const target = hold.target ?? {};
    const checks: boolean[] = [];
    if (target.harness !== undefined) checks.push(target.harness === candidate.harness);
    if (target.provider !== undefined) {
      const providerNames = [
        candidate.provider,
        account?.settings.provider,
        ...(account?.settings.aliases ?? []),
      ];
      checks.push(providerNames.includes(target.provider));
    }
    if (target.pool !== undefined) checks.push(target.pool === candidate.pool);
    if (target.accountId !== undefined) {
      checks.push(accountId !== null && target.accountId === accountId);
    }
    if (checks.length > 0 && checks.every(Boolean)) {
      void id;
      return `admission_hold: ${hold.reason}`;
    }
  }
  return null;
}
