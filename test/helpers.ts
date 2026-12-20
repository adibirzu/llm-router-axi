import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach } from "vitest";

import { main } from "../src/cli.js";
import { configDir, readDefaultPolicy } from "../src/policy/index.js";
import type { Policy } from "../src/policy/types.js";

export interface Sandbox {
  /** The per-test temporary directory. */
  dir: () => string;
  writeJson: (name: string, value: unknown) => string;
  writePolicy: (policy: unknown) => void;
}

/**
 * Isolate config and state under a fresh temporary home for every test, with
 * usage-axi pointed at a missing binary so nothing reads live telemetry.
 */
export function useSandbox(prefix: string): Sandbox {
  let dir = "";
  let savedExitCode: typeof process.exitCode;
  let savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    savedExitCode = process.exitCode;
    savedEnv = {
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      LLM_ROUTER_STATE_FILE: process.env.LLM_ROUTER_STATE_FILE,
      LLM_ROUTER_USAGE_AXI: process.env.LLM_ROUTER_USAGE_AXI,
      LLM_ROUTER_MACHINE_JSON: process.env.LLM_ROUTER_MACHINE_JSON,
      LLM_ROUTER_OPENCODE_CONFIG: process.env.LLM_ROUTER_OPENCODE_CONFIG,
    };
    process.exitCode = 0;
    dir = mkdtempSync(join(tmpdir(), `llm-router-axi-${prefix}-`));
    process.env.XDG_CONFIG_HOME = join(dir, "config");
    process.env.XDG_STATE_HOME = join(dir, "state");
    delete process.env.LLM_ROUTER_STATE_FILE;
    process.env.LLM_ROUTER_USAGE_AXI = join(dir, "missing-usage-axi");
  });

  afterEach(() => {
    process.exitCode = savedExitCode ?? 0;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  return {
    dir: () => dir,
    writeJson: (name, value) => {
      const path = join(dir, name);
      writeFileSync(path, JSON.stringify(value));
      return path;
    },
    writePolicy: (policy) => {
      mkdirSync(configDir(), { recursive: true });
      writeFileSync(join(configDir(), "policy.json"), JSON.stringify(policy, null, 2));
    },
  };
}

export async function run(argv: string[]): Promise<{ output: string; exitCode: number }> {
  process.exitCode = 0;
  let output = "";
  await main({
    argv,
    stdout: {
      write: (chunk: string) => {
        output += chunk;
        return true;
      },
    },
  });
  return { output, exitCode: Number(process.exitCode ?? 0) };
}

export function cloneDefault(): Policy {
  return JSON.parse(JSON.stringify(readDefaultPolicy())) as Policy;
}

/** A fixed clock so fixtures never go stale: 2026-01-01T00:00:00Z. */
export const NOW = "1767225600";
export const GENERATED_AT = "2026-01-01T00:00:00Z";

export function usage(providers: unknown[], machine?: unknown): unknown {
  return {
    schemaVersion: 5,
    generatedAt: GENERATED_AT,
    providers,
    ...(machine ? { machine } : {}),
  };
}

export function fresh(provider: string, percentRemaining: number, id = "all"): unknown {
  return {
    provider,
    state: { status: "fresh", stale: false },
    windows: [{ id, percentRemaining }],
  };
}

/** A fresh agy row carrying both split pools. */
export function freshAgy(gemini = 80, nonGemini = 80): unknown {
  return {
    provider: "agy",
    state: { status: "fresh", stale: false },
    windows: [
      { id: "gemini_5h", percentRemaining: gemini },
      { id: "gemini_weekly", percentRemaining: gemini },
      { id: "claude_gpt_5h", percentRemaining: nonGemini },
      { id: "claude_gpt_weekly", percentRemaining: nonGemini },
    ],
  };
}
