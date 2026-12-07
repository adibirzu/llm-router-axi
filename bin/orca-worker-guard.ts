import { spawnSync } from "node:child_process";

import { guardMain } from "../src/orca-guard.js";

/**
 * `orca-worker-guard` — drop-in wrapper in front of the real orca binary
 * ($ORCA_REAL_BIN, default `orca`). Non-worker-start invocations pass through
 * untouched; `orchestration worker-start` is gated by llm-router-axi's
 * project fences, manual admission holds, and the daily quota ceiling.
 */
async function run(): Promise<void> {
  const output = await guardMain(process.argv.slice(2), {
    spawn: (bin, args) => spawnSync(bin, args, { stdio: ["ignore", "inherit", "inherit"] }),
  });
  if (output.length > 0) {
    process.stdout.write(`${output}\n`);
  }
  if (output.length > 0) {
    try {
      const parsed = JSON.parse(output) as { allowed?: boolean };
      if (parsed.allowed === false) process.exitCode = 1;
    } catch {
      // TOON output: leave the exit code alone.
    }
  }
}

run();
