import { execFile } from "node:child_process";

// Keep the signed request body in a pipe, never in argv or a temporary file.
const OCI_CHAT = String.raw`
import sys

# Python's -c adds the current directory before installed dependencies.
sys.path = [path for path in sys.path if path]

import json
import oci
import requests

request = json.load(sys.stdin)
config = oci.config.from_file(profile_name=request['profile'])
signer = oci.signer.Signer(
    config['tenancy'], config['user'], config['fingerprint'],
    private_key_file_location=config.get('key_file'),
    pass_phrase=config.get('pass_phrase'),
    private_key_content=config.get('key_content'),
)
with requests.Session() as session:
    session.trust_env = False
    session.mount('https://', requests.adapters.HTTPAdapter(max_retries=0))
    if 'body' not in request:
        json.dump({'ok': True}, sys.stdout)
        sys.exit(0)
    response = session.post(
        request['endpoint'], json=request['body'], auth=signer,
        timeout=(10, 110), allow_redirects=False,
    )
    try:
        body = response.json()
    except ValueError:
        body = None
    json.dump({'ok': 200 <= response.status_code < 300, 'body': body}, sys.stdout)
`;

export function ociGrokTransport(python: string, profile: string, region: string) {
  const endpoint = `https://inference.generativeai.${region}.oci.oraclecloud.com/20231130/actions/chat`;
  const run = (body?: Record<string, unknown>): Promise<{ ok: boolean; body: unknown }> => new Promise((resolve, reject) => {
    const child = execFile(python, ["-B", "-c", OCI_CHAT], {
      env: { HOME: process.env.HOME, PATH: process.env.PATH },
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
      killSignal: "SIGKILL",
    }, (error, stdout) => {
      if (error) return reject(new Error("OCI transport failed"));
      try {
        const result = JSON.parse(stdout) as { ok?: unknown; body?: unknown } | null;
        if (typeof result?.ok !== "boolean") return reject(new Error("OCI transport response invalid"));
        resolve({ ok: result.ok, body: result.body });
      } catch {
        reject(new Error("OCI transport response invalid"));
      }
    });
    child.stdin?.on("error", () => child.kill("SIGKILL"));
    child.stdin?.end(JSON.stringify({ endpoint, profile, body }));
  });
  return {
    async preflight(): Promise<void> {
      if (!(await run()).ok) throw new Error("OCI transport setup failed");
    },
    send: (body: Record<string, unknown>) => run(body),
  };
}
