import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { localSlotRefusal } from "../src/capacity.js";
import { measureMachine } from "../src/machine.js";
import { readDefaultPolicy } from "../src/policy/index.js";
import { runText } from "../src/probe.js";

let dir: string;
const fixed = {
  suiteCount: 0, suiteSlotFree: true, memoryFreePct: 60, memoryPressure: "normal",
  loadPerCore: 0.1, swapUsedPct: 0, swapouts: 0,
  llamaParallel: 2, llamaSlotsTotal: 2, llamaSlotsBusy: 2, llamaSlotFree: false,
};

function fixture(fields: Record<string, unknown>) {
  writeFileSync(join(dir, "machine.json"), JSON.stringify({ ...fixed, ...fields }));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "router-probes-"));
  vi.stubEnv("PATH", dir);
  vi.stubEnv("LLM_ROUTER_MACHINE_JSON", join(dir, "machine.json"));
  vi.stubEnv("LLM_ROUTER_FLEET_AGENTS", undefined);
  vi.stubEnv("LLM_ROUTER_LLAMA_SLOTS_URL", "off");
  writeFileSync(join(dir, "ps"), `#!/bin/sh
    : > "$PATH/probed"
    case "$*" in
      *args=*) echo '90 claude' ;;
      *) echo '90 1 32 R 0:00.00 claude' ;;
    esac
  `, { mode: 0o755 });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("derives missing counts from explicit legacy and idle fixture roots without sampling ps", async () => {
  const roots = [
    { pid: 10, comm: "vibe", match: "vibe", via: "comm" },
    { pid: 20, comm: "codex", match: "codex", via: "comm", state: "idle", stateReason: "quiet" },
  ];
  fixture({ roots, excludedHelpers: 3 });
  expect(await measureMachine()).toMatchObject({
    agents: 1, totalAgents: 2, idleAgents: 1, idleByAdapter: { codex: 1 }, excludedHelpers: 3, roots,
  });
  fixture({ roots: [] });
  expect(await measureMachine()).toMatchObject({
    agents: 0, totalAgents: 0, idleAgents: 0, idleByAdapter: {}, roots: [],
  });
  expect(existsSync(join(dir, "probed"))).toBe(false);
});

it("samples live workers when a fixture supplies neither agents nor roots", async () => {
  fixture({});
  expect(await measureMachine()).toMatchObject({ agents: 1, roots: [{ pid: 90, state: "active" }] });
  expect(existsSync(join(dir, "probed"))).toBe(true);
});

it("reads later OpenCode arguments to exclude new service heartbeats but retain run prompts", async () => {
  fixture({});
  writeFileSync(join(dir, "ps"), `#!/bin/sh
    case "$*" in
      *args=*)
        echo '10 codex'
        if test -f "$PATH/args"; then
          echo '11 opencode serve --service'
          echo '21 opencode run explain serve --service'
        fi
        : > "$PATH/args" ;;
      *)
        echo '10 1 32 S 0:00.00 codex'
        echo '20 1 32 S 0:00.00 claude'
        if test -f "$PATH/first"; then
          echo '11 10 32 R 0:00.00 opencode'
          echo '21 20 32 R 0:00.00 opencode'
        fi
        : > "$PATH/first" ;;
    esac
  `);
  expect(await measureMachine()).toMatchObject({
    agents: 1, roots: [{ pid: 10, state: "idle" }, { pid: 20, stateReason: "active-descendant" }],
  });
});

it("discards stdout after the deadline even when SIGTERM produces a clean exit", async () => {
  const args = ["-c", "trap 'exit 0' TERM; echo sample; while :; do /bin/sleep 0.02; done"];
  expect(await runText("/bin/sh", ["-c", "echo sample"], 1000)).toBe("sample");
  expect(await runText("/bin/sh", args, 250)).toBeNull();
});

it("checks local slots without probing the fleet and respects usage and previously merged gauges", async () => {
  fixture({});
  const policy = readDefaultPolicy();
  const profiles = [{ harness: "opencode", provider: "local" }];
  const missing = { available: false, reason: "missing" } as const;
  expect(await localSlotRefusal(policy, missing, profiles)).toContain("slots are full");
  expect(existsSync(join(dir, "probed"))).toBe(false);
  const free = { ...fixed, llamaSlotsBusy: 0, llamaSlotFree: true } as const;
  expect(await localSlotRefusal(policy, { available: true, data: { providers: [], machine: free } }, profiles)).toBeNull();
  expect(await localSlotRefusal(policy, missing, profiles, free)).toBeNull();
  expect(existsSync(join(dir, "probed"))).toBe(false);
});
