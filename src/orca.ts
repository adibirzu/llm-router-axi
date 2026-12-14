import { runText } from "./probe.js";

type SessionState = "working" | "active" | "done" | "idle";
type ChatGroup = { count: number; state: SessionState };
export type OrcaActivity = {
  panes: Map<number, SessionState>;
  chats: Map<string, ChatGroup>;
};

type Row = Record<string, unknown>;

function record(value: unknown): value is Row {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter(record) : [];
}

async function worktrees(args: string[]): Promise<Row[]> {
  const cli = process.env.ORCA_CLI_COMMAND || (process.platform === "linux" ? "orca-ide" : "orca");
  const result = await runText(cli, [...args, "--environment", "local", "--json"], 1200);
  if (!result) return [];
  try {
    const data: unknown = JSON.parse(result);
    if (record(data) && data.ok !== false && record(data.result)) return rows(data.result.worktrees);
  } catch {
    // Orca may be unavailable or return a non-JSON diagnostic.
  }
  return [];
}

function stateOf(agent: Row): SessionState | undefined {
  const main = record(agent.mainAgent) ? agent.mainAgent.state : undefined;
  return (["working", "active", "done", "idle"] as const).find(
    (state) => agent.state === state || main === state,
  );
}

function adapterName(agent: string): string {
  if (agent === "antigravity") return "agy";
  if (agent === "cursor") return "cursor-agent";
  return agent;
}

/** Only local pane PIDs and unambiguous live chat states leave this boundary. */
export async function readOrcaActivity(): Promise<OrcaActivity> {
  const [status, memory] = await Promise.all([
    worktrees(["worktree", "ps", "--since", "7d"]),
    worktrees(["diagnostics", "memory"]),
  ]);
  const panes = new Map<number, SessionState>();
  const groups = new Map<string, { count: number; state: SessionState | "mixed" }>();
  const byId = new Map(status.map((tree) => [tree.worktreeId, tree]));
  for (const tree of memory) {
    if (typeof tree.worktreeId !== "string") continue;
    const agents = rows(byId.get(tree.worktreeId)?.agents);
    for (const session of rows(tree.sessions)) {
      if (typeof session.pid !== "number" || session.pid <= 1 || typeof session.paneKey !== "string") continue;
      const agent = agents.find((a) => a.paneKey === session.paneKey);
      const state = agent && stateOf(agent);
      if (state) panes.set(session.pid, state);
    }
    // Structured chats have no PID. An unresolved chat also breaks consensus.
    for (const chat of rows(tree.chats)) {
      if (typeof chat.agent !== "string") continue;
      const adapter = adapterName(chat.agent);
      const agent = typeof chat.agentSessionId === "string"
        ? agents.find((a) => a.orcaSessionId === chat.agentSessionId)
        : undefined;
      const state = agent ? stateOf(agent) : undefined;
      const group = groups.get(adapter);
      if (!group) {
        groups.set(adapter, { count: 1, state: state ?? "mixed" });
      } else {
        group.count += 1;
        if (state !== group.state) group.state = "mixed";
      }
    }
  }
  const chats = new Map<string, ChatGroup>();
  for (const [adapter, { count, state }] of groups) {
    if (state !== "mixed") chats.set(adapter, { count, state });
  }
  return { panes, chats };
}
