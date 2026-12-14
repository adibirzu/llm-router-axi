import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { countHarnessWorkers, measureMachine, readFleet } from "../src/machine.js";

function tempDir() {
  const dir = mkdtempSync(join(tmpdir(), "router-activity-"));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const fixed = {
  suiteCount: 0, suiteSlotFree: true, llamaParallel: 2, llamaSlotsTotal: 2,
  llamaSlotsBusy: 0, llamaSlotFree: true,
};

afterEach(() => {
  vi.unstubAllEnvs();
});

it("excludes ChatGPT's embedded codex and its helper tree, keeping a standalone worker", () => {
  const comm = [
    "10 1 32 S 0:00.00 /Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
    "11 10 32 R 0:00.00 /Applications/ChatGPT.app/Contents/Resources/codex-cli/codex",
    "12 11 32 R 0:00.00 codex-code-mode-host",
    "13 10 32 S 0:00.00 /opt/bin/codex",
    "14 1 32 R 0:00.00 /opt/bin/codex",
  ].join("\n");
  expect(readFleet(comm, "14 codex")).toMatchObject({
    agents: 1, totalAgents: 1, idleAgents: 0, excludedHelpers: 2, procs: 1,
    roots: [{ pid: 14, state: "active", stateReason: "runnable" }],
  });
});

it("retains a quiet launchd orphan and idle interactive tabs without charging them", () => {
  const comm = [
    "20 1 16 S 135:13.12 codex",
    "30 1 16 S 1:00.00 /Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
    "31 30 16 S+ 2:00.00 claude",
    "32 31 16 S 1:00.00 node",
    "40 1 16 S 1:00.00 sshd",
    "41 40 16 S+ 0:00.00 codex",
    "42 40 16 S+ 0:00.00 agy",
    "43 42 16 S 0:00.00 zsh",
    "44 43 16 R+ 0:00.00 git",
    "45 1 16 R 0:00.00 codex",
  ].join("\n");
  expect(readFleet(comm, "32 node mcp-server")).toMatchObject({
    agents: 2, totalAgents: 5, idleAgents: 3, idleByAdapter: { codex: 2, claude: 1 },
    roots: [
      { pid: 20, state: "idle", stateReason: "idle-orphan" },
      { pid: 31, state: "idle", stateReason: "quiet" },
      { pid: 41, state: "idle", stateReason: "quiet" },
      { pid: 42, state: "active", stateReason: "active-descendant" },
      { pid: 45, state: "active", stateReason: "runnable" },
    ],
  });
});

it("reports unknown counts when ps fails", () => {
  expect(readFleet(null, null)).toMatchObject({
    agents: null, totalAgents: null, idleAgents: null, idleByAdapter: null, excludedHelpers: null,
  });
});

const processes = [
  "50 1 32 S 1:00.00 orca-terminal-host",
  "51 50 32 S 0:00.00 login",
  "52 51 32 S 0:00.00 zsh",
  "53 52 32 S 0:00.00 codex",
  "54 50 32 S 0:00.00 claude",
  "55 50 32 S 0:00.00 agy",
  "56 1 32 S 0:00.00 sshd",
  "57 56 32 S 0:59.99 opencode",
  "58 1 32 S 0:00.00 orca-provider-exec",
  "59 58 32 S 0:00.00 codex",
].join("\n");

async function probe(orca?: string, snapshot = processes) {
  const { dir, cleanup } = tempDir();
  try {
    vi.stubEnv("LLM_ROUTER_MACHINE_JSON", undefined);
    vi.stubEnv("PATH", dir);
    vi.stubEnv("ORCA_CLI_COMMAND", join(dir, "orca"));
    vi.stubEnv("LLM_ROUTER_LLAMA_SLOTS_BUSY", "unknown");
    const executable = (name: string, script: string) =>
      writeFileSync(join(dir, name), "#!/bin/sh\n" + script, { mode: 0o755 });
    executable("ps", `case "$*" in
      *args=*) echo '53 codex private-prompt' ;;
      *) if test -f "$PATH/first"; then echo '${snapshot.replace("0:59.99", "1:00.08")}';
         else : > "$PATH/first"; echo '${snapshot}'; fi ;;
    esac`);
    if (orca) executable("orca", orca);
    return await measureMachine();
  } finally {
    cleanup();
  }
}

it("joins Orca by worktree and pane or live chat, including zero-CPU streams", async () => {
  const agents = [
    { paneKey: "a", state: "working", prompt: "private-prompt" },
    { paneKey: "b", mainAgent: { state: "done" } },
    { paneKey: "c", state: "idle" },
    { orcaSessionId: "chat", structuredHostOwned: true, agentType: "codex", state: "working" },
  ];
  const sessions = [{ paneKey: "a", pid: 51 }, { paneKey: "b", pid: 54 }, { paneKey: "c", pid: 55 }];
  const chats = [{ agentSessionId: "chat", agent: "codex" }];
  const response = (worktrees: unknown[]) => JSON.stringify({ ok: true, result: { worktrees } });
  const machine = await probe(`case "$1" in
    worktree) echo '${response([{ worktreeId: "w", agents }, { worktreeId: "other", agents: [{ paneKey: "a", state: "done" }] }])}' ;;
    diagnostics) echo '${response([{ worktreeId: "w", sessions, chats }])}' ;;
    *) exit 1 ;;
  esac`);
  expect(machine).toMatchObject({
    agents: 3, totalAgents: 5, idleAgents: 2, idleByAdapter: { claude: 1, agy: 1 },
    roots: [
      { pid: 53, state: "active", stateReason: "orca-working" },
      { pid: 54, state: "idle", stateReason: "orca-done" },
      { pid: 55, state: "idle", stateReason: "orca-idle" },
      { pid: 57, state: "active", stateReason: "cpu-delta" },
      { pid: 59, state: "active", stateReason: "orca-working" },
    ],
  });
  expect(JSON.stringify(machine)).not.toContain("private-prompt");
});

it.each([
  ["missing", undefined],
  ["error", "exit 1"],
  ["malformed", "echo invalid"],
  ["timeout", "exec /bin/sleep 8"],
] as const)("uses OS activity when Orca is unavailable (%s)", async (_, command) => {
  const machine = await probe(command);
  expect(machine).toMatchObject({ agents: 1, totalAgents: 5, idleAgents: 4, excludedHelpers: 0 });
  expect(machine.roots?.filter((root) => root.state === "active")).toEqual([
    { pid: 57, match: "opencode", comm: "opencode", via: "comm", state: "active", stateReason: "cpu-delta" },
  ]);
}, 3000);

it("ignores an OpenCode service heartbeat but counts a tool working under the service", () => {
  const comm = [
    "60 1 32 S 0:00.00 Terminal",
    "61 60 32 S 0:00.00 opencode",
    "62 61 32 R 0:02.30 opencode",
    "63 60 32 S 0:00.00 opencode",
    "64 63 32 R 0:02.30 opencode",
    "65 64 32 R 0:00.00 git",
  ].join("\n");
  const argv = "62 /bin/opencode serve --service\n64 opencode serve --service";
  expect(readFleet(comm, argv)).toMatchObject({
    agents: 1, totalAgents: 2, procs: 5,
    roots: [{ pid: 61, state: "idle" }, { pid: 63, state: "active", stateReason: "active-descendant" }],
  });
});

it("keeps activity metadata on a machine fixture and drops private fields", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const fixture = join(dir, "snapshot.json");
    writeFileSync(fixture, JSON.stringify({
      ...fixed, agents: 0, totalAgents: 1, idleAgents: 1, excludedHelpers: 2,
      idleByAdapter: { codex: 1, "private-value": 1 },
      roots: [{ pid: 7, match: "codex", comm: "codex", via: "comm", state: "idle", stateReason: "quiet", argv: "private-value" }],
    }));
    vi.stubEnv("LLM_ROUTER_MACHINE_JSON", fixture);
    const machine = await measureMachine();
    expect(machine.idleByAdapter).toEqual({ codex: 1 });
    expect(machine.roots).toEqual([
      { pid: 7, match: "codex", comm: "codex", via: "comm", state: "idle", stateReason: "quiet" },
    ]);
    expect(JSON.stringify(machine)).not.toContain("private-value");
  } finally {
    cleanup();
  }
});

function structuredProbe(snapshot: string, agent: string, states: string[]) {
  const reply = (worktrees: unknown[]) => JSON.stringify({ ok: true, result: { worktrees } });
  const status = states.map((state, i) => ({
    worktreeId: String(i), agents: [{ orcaSessionId: `chat-${i}`, state }],
  }));
  const memory = states.map((_, i) => ({
    worktreeId: String(i), chats: [{ agentSessionId: `chat-${i}`, agent }],
  }));
  return probe(`case "$1" in
    worktree) echo '${reply(status)}' ;;
    diagnostics) echo '${reply(memory)}' ;;
    *) exit 1 ;;
  esac`, snapshot);
}

const twoStreams = [
  "70 1 32 S 0:00.00 orca-provider-exec",
  "71 70 32 S 0:00.00 agy",
  "72 1 32 S 0:00.00 orca-provider-exec",
  "73 72 32 S 0:00.00 agy",
].join("\n");

it("counts both quiet structured streams when both live chats are working", async () => {
  const machine = await structuredProbe(twoStreams, "antigravity", ["working", "working"]);
  expect(machine).toMatchObject({
    agents: 2, idleAgents: 0,
    roots: [
      { pid: 71, state: "active", stateReason: "orca-working" },
      { pid: 73, state: "active", stateReason: "orca-working" },
    ],
  });
});

it("respects unanimous completion even if a structured process wakes up", async () => {
  const machine = await structuredProbe(twoStreams.replace("71 70 32 S", "71 70 32 R"), "antigravity", ["done", "done"]);
  expect(machine).toMatchObject({
    agents: 0, idleByAdapter: { agy: 2 },
    roots: [{ pid: 71, stateReason: "orca-done" }, { pid: 73, stateReason: "orca-done" }],
  });
});

it.each([
  { cause: "mixed states", states: ["working", "done"] },
  { cause: "missing state", states: ["working", "unknown"] },
  { cause: "too few chats", states: ["working"] },
  { cause: "too many chats", states: ["working", "working", "working"] },
])("uses OS evidence for structured workers with $cause", async ({ states }) => {
  const machine = await structuredProbe(twoStreams.replace("73 72 32 S", "73 72 32 R"), "antigravity", states);
  expect(machine).toMatchObject({
    agents: 1, idleAgents: 1,
    roots: [
      { pid: 71, state: "idle", stateReason: "quiet" },
      { pid: 73, state: "active", stateReason: "runnable" },
    ],
  });
});

it("matches a wrapped Cursor chat without assigning it to standalone cursor-agent", async () => {
  const machine = await structuredProbe([
    "80 1 32 S 0:00.00 orca-provider-exec",
    "81 80 32 S 0:00.00 zsh",
    "82 81 32 S 0:00.00 cursor-agent",
    "83 1 32 S 0:00.00 cursor-agent",
  ].join("\n"), "cursor", ["active"]);
  expect(machine).toMatchObject({
    agents: 1,
    roots: [
      { pid: 82, state: "active", stateReason: "orca-active" },
      { pid: 83, state: "idle", stateReason: "idle-orphan" },
    ],
  });
});

it("keeps a pane active when either the main or aggregate agent is working", async () => {
  const agents = [
    { paneKey: "a", state: "done", mainAgent: { state: "working" } },
    { paneKey: "b", state: "active", mainAgent: { state: "idle" } },
  ];
  const sessions = [{ paneKey: "a", pid: 51 }, { paneKey: "b", pid: 54 }];
  const machine = await probe(`case "$1" in
    worktree) echo '${JSON.stringify({ result: { worktrees: [{ worktreeId: "w", agents }] } })}' ;;
    diagnostics) echo '${JSON.stringify({ result: { worktrees: [{ worktreeId: "w", sessions }] } })}' ;;
  esac`);
  expect(machine.roots?.slice(0, 2)).toMatchObject([
    { pid: 53, state: "active", stateReason: "orca-working" },
    { pid: 54, state: "active", stateReason: "orca-active" },
  ]);
});

it("rejects arrays as idleByAdapter fixture data", async () => {
  const { dir, cleanup } = tempDir();
  try {
    const file = join(dir, "snapshot.json");
    writeFileSync(file, JSON.stringify({ ...fixed, agents: 0, idleByAdapter: [] }));
    vi.stubEnv("LLM_ROUTER_MACHINE_JSON", file);
    expect((await measureMachine()).idleByAdapter).toBeNull();
  } finally {
    cleanup();
  }
});

it("ignores service heartbeats with spaced paths and flags before --service", () => {
  const comm = [
    "90 1 32 S 0:00.00 opencode",
    "91 90 32 R 0:02.30 /opt/My Tools/opencode",
    "92 1 32 S 0:00.00 opencode",
    "93 92 32 R 0:02.30 opencode",
  ].join("\n");
  const argv = "91 /opt/My Tools/opencode serve --service\n93 opencode serve --port 1234 --service";
  expect(readFleet(comm, argv)).toMatchObject({ agents: 0, idleByAdapter: { opencode: 2 } });
});

it("ignores runnable and CPU-active orphan services while retaining their active tools", () => {
  const comm = [
    "100 1 32 R 0:00.00 opencode",
    "101 1 32 S 0:00.00 opencode",
    "102 1 32 R 0:00.00 opencode",
    "103 102 32 R 0:00.00 git",
  ].join("\n");
  const later = comm.replace("101 1 32 S 0:00.00", "101 1 32 S 0:00.30");
  const argv = [100, 101, 102].map((pid) => `${pid} opencode serve --service`).join("\n");
  expect(readFleet(comm, argv, new Set(), later)).toMatchObject({
    agents: 1, totalAgents: 3, procs: 4,
    roots: [
      { pid: 100, state: "idle", stateReason: "idle-orphan" },
      { pid: 101, state: "idle", stateReason: "idle-orphan" },
      { pid: 102, state: "active", stateReason: "active-descendant" },
    ],
  });
});

it("keeps real worker turns that mention service syntax or use a different option", () => {
  const argv = [
    "111 /opt/My Tools/opencode run explain /bin/opencode serve --service",
    "112 opencode serve --service-name example",
    "113 opencode run serve --service",
    "114 opencode serve -- --service",
  ].join("\n");
  const comm = [111, 112, 113, 114].map((pid) => `${pid} 1 32 R 0:00.00 opencode`).join("\n");
  expect(readFleet(comm, argv).agents).toBe(4);
});

it("requires a 20 ms CPU delta from the same process, including for descendants", () => {
  const first = [
    "1 0 32 S 0:00.00 init",
    "2 1 1024 S 0:00.00 claude",
    "3 1 1024 S 0:00.00 codex",
    "4 1 1024 S 0:00.00 agy",
    "5 1 1024 S 0:00.00 grok",
    "6 5 1024 S 1-01:20:00 git",
  ].join("\n");
  const later = [
    "2 1 1024 S 0:00.01 claude",
    "3 1 1024 S 0:00.02 codex",
    "4 8 1024 R 0:01.00 agy",
    "5 1 1024 R 0:01.00 bash",
    "6 5 1024 S 1-01:20:01 git",
  ].join("\n");
  expect(readFleet(first, "2 claude", new Set(), later)).toMatchObject({
    agents: 2, procs: 5, residentMb: 5,
    roots: [
      { pid: 2, state: "idle" }, { pid: 3, stateReason: "cpu-delta" },
      { pid: 4, state: "idle" }, { pid: 5, stateReason: "active-descendant" },
    ],
  });
});

it("counts legacy and active Vibe invocations under both exact names, ignoring idle roots", () => {
  const comm = ["node", "python3", "mistral-vibe", "mistral-vibe-worker", "node", "node", "node"]
    .map((name, i) => `${i + 2} 1 32 ${name}`).join("\n");
  const argv = [
    "2 node --no-warnings /bin/mistral-vibe", "3 python3 -m vibe",
    "6 node build.js /srv/projects/vibe", "7 node /vibe/index.js", "8 node run.js --workspace mistral-vibe",
  ].join("\n");
  const { roots } = readFleet(comm, argv);
  expect(roots?.map(({ pid, match }) => [pid, match])).toEqual([[2, "mistral-vibe"], [3, "vibe"], [4, "mistral-vibe"]]);
  expect(countHarnessWorkers({ roots: roots ?? undefined }, "mistral-vibe")).toBe(3);
});

it("charges active and legacy roots but ignores idle sessions of the same harness", () => {
  const root = { comm: "codex", via: "comm", match: "codex" } as const;
  expect(countHarnessWorkers({ roots: [
    { ...root, pid: 1 }, { ...root, pid: 2, state: "active", stateReason: "runnable" },
    { ...root, pid: 3, state: "idle", stateReason: "quiet" },
  ] }, "codex")).toBe(2);
});

it("attributes new runnable tools through the second sample's tree without changing resource totals", () => {
  const first = [
    "10 1 1024 S 0:00.00 codex",
    "11 10 1024 S 0:00.00 sh",
    "12 11 1024 S 0:00.00 git",
    "20 1 1024 S 0:00.00 claude",
    "30 1 1024 S 0:00.00 agy",
  ].join("\n");
  const later = [
    first.replace("11 10", "11 20").replace("12 11 1024 S", "12 11 1024 R"),
    "31 30 1024 S 0:00.00 sh",
    "32 31 1024 R 0:00.00 git",
  ].join("\n");
  expect(readFleet(first, "10 codex", new Set(), later)).toMatchObject({
    agents: 2, totalAgents: 3, procs: 5, residentMb: 5,
    roots: [
      { pid: 10, state: "idle" },
      { pid: 20, stateReason: "active-descendant" },
      { pid: 30, stateReason: "active-descendant" },
    ],
  });
});

it.each(["10 2 32 S 0:00.00 codex", "10 1 32 S 0:00.00 sh", ""])(
  "does not credit later descendants to a replaced or missing worker (%s)", (root) => {
    const first = "10 1 32 S 0:00.00 codex\n11 10 32 S 0:00.00 git";
    const later = [root, "11 10 32 R 0:00.00 git", "12 10 32 R 0:00.00 git"].join("\n");
    expect(readFleet(first, "10 codex", new Set(), later).agents).toBe(0);
  },
);

it("ignores later service and desktop activity but charges tools beneath a service", () => {
  const first = [10, 20, 30].map((pid) => `${pid} 1 32 S 0:00.00 codex`).join("\n");
  const later = [
    first, "11 10 32 R 0:00.00 opencode",
    "21 20 32 R 0:00.00 /Applications/ChatGPT.app/Contents/MacOS/ChatGPT",
    "22 21 32 R 0:00.00 codex",
    "31 30 32 R 0:00.00 opencode", "32 31 32 R 0:00.00 git",
  ].join("\n");
  const argv = "11 opencode serve --service\n31 opencode serve --service";
  expect(readFleet(first, argv, new Set(), later)).toMatchObject({
    agents: 1, roots: [{ state: "idle" }, { state: "idle" }, { stateReason: "active-descendant" }],
  });
});

it("uses the full OpenCode executable path to distinguish a service from a run prompt", () => {
  const path = "/opt/opencode builds/opencode";
  const first = [10, 20].map((pid) => `${pid} 1 32 R 0:00.00 ${path}`).join("\n");
  const argv = `10 ${path} serve --port 123 --service\n20 ${path} run "opencode serve --service"`;
  expect(readFleet(first, argv)).toMatchObject({
    agents: 1, roots: [{ pid: 10, state: "idle" }, { pid: 20, state: "active" }],
  });
});
