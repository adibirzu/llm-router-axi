import { execFile } from "node:child_process";

/** A failed machine probe is unreadable. Never surface process output in errors. */
export function runText(file: string, args: string[], timeout = 2000): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    const child = execFile(file, args, { maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      clearTimeout(deadline);
      resolve(error ? null : stdout.trim() || null);
    });
    const deadline = setTimeout(() => {
      // Settle before termination. The child may handle SIGTERM and exit 0.
      resolve(null);
      if (!child.kill("SIGTERM")) return;
      const cleanup = setTimeout(() => child.kill("SIGKILL"), 100);
      cleanup.unref();
      child.once("exit", () => clearTimeout(cleanup));
    }, timeout);
  }).catch(() => null);
}
