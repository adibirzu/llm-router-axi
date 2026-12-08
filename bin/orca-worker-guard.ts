import { spawnSync } from "node:child_process";

import { guardMainWithExit } from "../src/orca-guard.js";

/**
 * `orca-worker-guard` — drop-in wrapper in front of the real orca binary
 * ($ORCA_REAL_BIN, default `orca`). Non-worker-start invocations pass through
 * untouched; `orchestration worker-start` is gated by llm-router-axi's
 * project fences, manual admission holds, and the daily quota ceiling.
 */
async function run(): Promise<void> {
  const res = await guardMainWithExit(process.argv.slice(2), {
    spawn: (bin, args) => spawnSync(bin, args, { stdio: ["ignore", "inherit", "inherit"] }),
  });
  if (res.output.length > 0) {
    process.stdout.write(`${res.output}\n`);
  }
  process.exitCode = res.exitCode;
}

run().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`orca-worker-guard: ${message}\n`);
  process.exitCode = 1;
});
