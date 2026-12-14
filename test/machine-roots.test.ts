import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { countWorkerRoots, readFleet } from "../src/machine.js";

const FIXTURES = fileURLToPath(new URL("fixtures/machine/", import.meta.url));

function readFixture(name: string): {
  comm: string;
  argv: string;
  golden: { residentMb: number; agents: number; procs: number };
} {
  const comm = readFileSync(`${FIXTURES}${name}.comm.ps`, "utf8");
  const argv = readFileSync(`${FIXTURES}${name}.argv.ps`, "utf8");
  const meta = JSON.parse(readFileSync(`${FIXTURES}${name}.json`, "utf8")) as {
    golden: { residentMb: number; agents: number; procs: number };
  };
  return { comm, argv, golden: meta.golden };
}

describe("invocation-root fleet counting (fixes 15-18 vs 8 agent overcount)", () => {
  it("collapses a real agent's own matching children, ignores a Claude.app GUI helper, and counts a codex node root once", () => {
    // A realistic snapshot: a live `claude` session whose loaded plugin spawned
    // an MCP server as `node` under a path containing `claude-plugins-official`
    // (matches "claude" via argv, but is a *child* of the claude root); the
    // Claude Desktop app's own GUI helper process (never matches: its comm is
    // "Claude Helper (Renderer)", not "node"/"python", so the argv branch never
    // triggers, and comm matching is exact); and a Codex invocation shaped like
    // usage-axi's `codex-triple` fixture (node wrapper -> codex -> codex-code-
    // mode-host, one invocation).
    const comm = [
      "  100     1    4096 claude",
      "  101   100    8192 node",
      "  200     1    1024 /Applications/Claude.app/Contents/MacOS/Claude",
      "  201   200    2048 /Applications/Claude.app/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer)",
      "  300     1    4096 node",
      "  301   300    8192 /opt/homebrew/bin/codex",
      "  302   301    2048 /opt/homebrew/bin/codex-code-mode-host",
    ].join("\n");
    const argv = [
      "100 claude --dangerously-skip-permissions",
      "101 node /Users/adi/.claude/plugins/cache/claude-plugins-official/imessage-mcp/dist/index.js",
      "200 /Applications/Claude.app/Contents/MacOS/Claude",
      "201 /Applications/Claude.app/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer) --type=renderer",
      "300 node /opt/homebrew/bin/codex",
      "301 /opt/homebrew/bin/codex",
      "302 /opt/homebrew/bin/codex-code-mode-host",
    ].join("\n");

    // Before the fix: every matching process is counted independently (no
    // collapse), so this same table reads 5 (claude=1, plugin-cache node
    // child=1, codex triple=3) instead of the 2 real invocation roots.
    const fleet = readFleet(comm, argv);
    expect(fleet.agents).toBe(2);
    expect(countWorkerRoots(comm, argv)).toBe(2);
    expect(fleet.roots).toEqual([
      { pid: 100, comm: "claude", match: "claude", via: "comm", state: "active", stateReason: "unmeasured" },
      { pid: 300, comm: "node", match: "codex", via: "argv", state: "active", stateReason: "unmeasured" },
    ]);
  });

  it("counts a running Vibe CLI invocation as one worker root and collapses its children", () => {
    const comm = [
      "  400     1    4096 vibe",
      "  401   400    1024 node",
      "  500     1    8192 node",
    ].join("\n");
    const argv = [
      "400 vibe --model mistral-large-4-0",
      "401 node /Users/adi/.local/share/vibe/worker.js",
      "500 node /Users/adi/.local/bin/vibe",
    ].join("\n");
    const fleet = readFleet(comm, argv);
    expect(fleet.agents).toBe(2);
    expect(fleet.roots).toEqual([
      { pid: 400, comm: "vibe", match: "vibe", via: "comm", state: "active", stateReason: "unmeasured" },
      { pid: 500, comm: "node", match: "vibe", via: "argv", state: "active", stateReason: "unmeasured" },
    ]);
  });

  it("does not count the Vibe desktop app or kanban daemon as a worker", () => {
    // `vibe` matches exactly (a whole comm or a whole argv path/word
    // component): the desktop app's `vibe-app-server` and `vibe-kanban` are
    // long-lived app daemons, not coding-agent invocations.
    const comm = [
      "  400     1    4096 vibe",
      "  471     1    4096 vibe-app-server",
      "  472   471    1024 node",
      "  473     1    2048 vibe-kanban",
    ].join("\n");
    const argv = [
      "400 vibe --model mistral-large-4-0",
      "471 /Applications/Vibe.app/Contents/MacOS/vibe-app-server",
      "472 node /Applications/Vibe.app/Contents/Resources/vibe-kanban/server.js",
      "473 vibe-kanban",
    ].join("\n");
    const fleet = readFleet(comm, argv);
    expect(fleet.agents).toBe(1);
    expect(fleet.roots).toEqual([{ pid: 400, comm: "vibe", match: "vibe", via: "comm", state: "active", stateReason: "unmeasured" }]);
  });

  it("reproduces usage-axi's vendored invocation-root goldens (codex-triple, cursor-daemon)", () => {
    for (const name of ["codex-triple", "cursor-daemon"]) {
      const { comm, argv, golden } = readFixture(name);
      const fleet = readFleet(comm, argv);
      expect(
        { residentMb: fleet.residentMb, agents: fleet.agents, procs: fleet.procs },
        `fixture ${name}`,
      ).toEqual(golden);
    }
  });

  it("returns a null root list (never a partial one) when a snapshot is unreadable", () => {
    const comm = "  100     1    4096 vibe";
    // No comm snapshot: nothing can be counted at all.
    for (const [commSnap, argvSnap] of [[null, null], [null, "100 vibe"], ["", ""]] as const) {
      const fleet = readFleet(commSnap, argvSnap);
      expect(fleet.agents).toBeNull();
      expect(fleet.roots).toBeNull();
    }
    // Comm snapshot present but argv missing: the agent count still comes
    // from comm (so the global agent ceiling keeps applying, matching
    // usage-axi's readFleet), but the invocation-root list is null — a
    // caller counting roots must fail closed instead of reading a partial
    // list (interpreter-hosted workers would be missed).
    for (const argvSnap of [null, ""]) {
      const fleet = readFleet(comm, argvSnap);
      expect(fleet.agents).toBe(1);
      expect(fleet.roots).toBeNull();
    }
  });
});
