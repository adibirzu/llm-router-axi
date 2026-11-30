import { AxiError } from "axi-sdk-js";

export const MCP_MODE_VALUES = ["none", "project"] as const;

/**
 * How many MCP servers a routed launch should start. `none` asks the harness
 * for zero; `project` leaves the harness to load whatever its own
 * configuration declares.
 */
export type McpMode = (typeof MCP_MODE_VALUES)[number];

interface ZeroMcp {
  /** Launch flags that take the harness to zero MCP servers. */
  flags: readonly string[];
  /** Extra flags that switch off one configured server, where the harness needs them. */
  perServer?: (name: string) => string[];
  /** What the flags alone do not cover. */
  note?: string;
}

/**
 * The verified zero-MCP launch flags, per harness CLI. A harness with no
 * entry has no flag this router has verified, and the plan says so instead of
 * guessing one.
 */
const ZERO_MCP: Readonly<Record<string, ZeroMcp>> = {
  claude: { flags: ["--strict-mcp-config"] },
  codex: {
    flags: ["--disable", "plugins"],
    perServer: (name) => ["-c", `mcp_servers.${name}.enabled=false`],
    note:
      "plugins are disabled; a server configured under mcp_servers still loads unless it is named in --mcp-servers, which adds -c mcp_servers.<name>.enabled=false for each",
  },
  opencode: {
    flags: [],
    note:
      "opencode has no MCP launch flag; it starts no MCP server unless its own config declares one under mcp",
  },
};

export interface McpPlan {
  mode: McpMode;
  /** Harness-native launch flags, separate from the fm-spawn axes. */
  harnessFlags: string[];
  note?: string;
}

/** The MCP launch plan for a harness in a mode, disabling the named servers. */
export function mcpPlan(harness: string, mode: McpMode, servers: string[]): McpPlan {
  if (mode === "project") return { mode, harnessFlags: [] };
  const zero = Object.hasOwn(ZERO_MCP, harness) ? ZERO_MCP[harness] : undefined;
  if (!zero) {
    return {
      mode,
      harnessFlags: [],
      note: `no verified zero-MCP launch flag for harness ${harness}`,
    };
  }
  const perServer = zero.perServer;
  return {
    mode,
    harnessFlags: [...zero.flags, ...(perServer ? servers.flatMap(perServer) : [])],
    ...(zero.note ? { note: zero.note } : {}),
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
