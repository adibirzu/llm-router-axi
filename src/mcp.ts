import { AxiError } from "axi-sdk-js";

export const MCP_MODE_VALUES = ["none", "project"] as const;

/**
 * How many MCP servers a routed launch should start. `none` asks the harness
 * for zero; `project` leaves the harness to load whatever its own
 * configuration declares.
 */
export type McpMode = (typeof MCP_MODE_VALUES)[number];

/**
 * How much of the harness's MCP surface the emitted flags switch off.
 * `complete`: every server. `named`: plugins plus the servers named in
 * `--mcp-servers`. `plugins-only`: plugin-provided servers and nothing else.
 * `none`: nothing; the harness's own configuration decides.
 */
export type McpCoverage = "complete" | "named" | "plugins-only" | "none";

interface ZeroMcp {
  /** Launch flags that take the harness toward zero MCP servers. */
  flags: readonly string[];
  /** What those flags cover with no server named. */
  coverage: McpCoverage;
  /** Extra flags that switch off one configured server, where the harness has them. */
  perServer?: (name: string) => string[];
  /** What the flags do not cover, with no server named. */
  note?: string;
  /** What they still do not cover once servers are named. */
  namedNote?: string;
}

/**
 * The verified zero-MCP launch flags, per harness CLI. A harness with no
 * entry has no flag this router has verified, and the plan says so instead of
 * guessing one.
 */
const ZERO_MCP: Readonly<Record<string, ZeroMcp>> = {
  claude: {
    flags: ["--strict-mcp-config"],
    coverage: "complete",
    note:
      "an enterprise managed-mcp.json keeps exclusive control over MCP servers: where one is deployed, Claude Code loads the servers it declares whatever the launch flags say",
  },
  codex: {
    flags: ["--disable", "plugins"],
    coverage: "plugins-only",
    perServer: (name) => ["-c", `mcp_servers.${name}.enabled=false`],
    note:
      "plugins are disabled; a server configured under mcp_servers still loads unless it is named in --mcp-servers, which adds -c mcp_servers.<name>.enabled=false for each",
    namedNote:
      "plugins and the named servers are disabled; a server configured under mcp_servers that is not named in --mcp-servers still loads",
  },
  opencode: {
    flags: [],
    coverage: "none",
    note:
      "opencode has no MCP launch flag; it starts no MCP server unless its own config declares one under mcp",
  },
};

export interface McpPlan {
  mode: McpMode;
  /**
   * True only when the harness CLI itself guarantees zero MCP servers from
   * the emitted flags. Naming servers never makes it true: the router cannot
   * see which other servers the harness has configured.
   */
  enforced: boolean;
  coverage: McpCoverage;
  /** Harness-native launch flags, separate from the fm-spawn axes. */
  harnessFlags: string[];
  note?: string;
}

/**
 * The MCP launch plan for a harness in a mode, switching off the named
 * servers. Naming servers for a harness that can neither switch them off one
 * by one nor shut out all of them is a usage error: dropping the names would
 * report a launch the caller did not ask for.
 */
export function mcpPlan(harness: string, mode: McpMode, servers: string[]): McpPlan {
  if (mode === "project") {
    return { mode, enforced: false, coverage: "none", harnessFlags: [] };
  }
  const zero = Object.hasOwn(ZERO_MCP, harness) ? ZERO_MCP[harness] : undefined;
  if (servers.length > 0 && zero?.coverage !== "complete" && !zero?.perServer) {
    throw new AxiError(
      `harness ${harness} cannot switch off named MCP servers (--mcp-servers)`,
      "VALIDATION_ERROR",
      [
        "Drop --mcp-servers, or remove those servers from the harness's own configuration",
        "Only codex takes per-server overrides; claude's strict flag already shuts out every server",
      ],
    );
  }
  if (!zero) {
    return {
      mode,
      enforced: false,
      coverage: "none",
      harnessFlags: [],
      note: `no verified zero-MCP launch flag for harness ${harness}`,
    };
  }
  const named = zero.perServer ? servers : [];
  const coverage = named.length > 0 ? "named" : zero.coverage;
  const note = named.length > 0 ? zero.namedNote : zero.note;
  return {
    mode,
    enforced: coverage === "complete",
    coverage,
    harnessFlags: [...zero.flags, ...named.flatMap(zero.perServer ?? (() => []))],
    ...(note ? { note } : {}),
  };
}

const SERVER_NAME = /^[A-Za-z0-9_-]+$/;

/**
 * Parse `--mcp-servers a,b`. A name becomes part of a launch flag, so only a
 * plain identifier is accepted and a refused value is never echoed back.
 */
export function parseMcpServers(value: string | undefined): string[] {
  const names = (value ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  if (names.some((name) => !SERVER_NAME.test(name))) {
    throw new AxiError("invalid value for --mcp-servers", "VALIDATION_ERROR", [
      "--mcp-servers takes comma-separated server names made of letters, digits, _ and -",
    ]);
  }
  return [...new Set(names)];
}
