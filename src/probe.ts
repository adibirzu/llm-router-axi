import { execFile } from "node:child_process";
import { promisify } from "node:util";

const capture = promisify(execFile);

/** A failed machine probe is unreadable. Never surface process output in errors. */
export async function runText(file: string, args: string[], timeout = 2000): Promise<string | null> {
  try {
    const { stdout } = await capture(file, args, { timeout, maxBuffer: 8 * 1024 * 1024 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}
