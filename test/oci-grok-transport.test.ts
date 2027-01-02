import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { ociGrokTransport } from "../src/oci-grok-transport.js";
import { useSandbox } from "./helpers.js";

const sandbox = useSandbox("oci-grok-transport");
const hasPython = process.platform !== "win32" &&
  spawnSync("python3", ["-I", "--version"], { stdio: "ignore" }).status === 0;

it.skipIf(!hasPython)("uses installed dependencies, sends once, and ignores Python files in the launch directory", async () => {
  const root = sandbox.dir();
  const workspace = join(root, "workspace");
  const venv = join(root, "venv");
  const env = { HOME: root, PATH: process.env.PATH };
  mkdirSync(workspace);
  execFileSync("python3", ["-I", "-m", "venv", "--without-pip", venv], { env });
  const python = join(venv, "bin", "python3");
  const installed = execFileSync(python, ["-I", "-c", "import sysconfig; print(sysconfig.get_path('purelib'))"], {
    env, encoding: "utf8",
  }).trim();
  writeFileSync(join(installed, "oci.py"), `from types import SimpleNamespace

def load_profile(*, profile_name):
    assert profile_name == 'fixture'
    return dict(tenancy='', user='', fingerprint='')

config = SimpleNamespace(from_file=load_profile)
signer = SimpleNamespace(Signer=lambda *args, **kwargs: None)
`);
  writeFileSync(join(installed, "requests.py"), `from pathlib import Path
from types import SimpleNamespace

class HTTPAdapter:
    def __init__(self, max_retries):
        self.max_retries = max_retries

adapters = SimpleNamespace(HTTPAdapter=HTTPAdapter)

class Session:
    def __enter__(self):
        self.https_adapter = HTTPAdapter(max_retries=1)
        return self
    def __exit__(self, *args):
        pass
    def mount(self, scheme, adapter):
        assert scheme == 'https://'
        self.https_adapter = adapter
    def post(self, url, *, json, allow_redirects, **kwargs):
        assert not allow_redirects
        status = json.get('status', 200)
        attempts = 1 + (self.https_adapter.max_retries if status == 503 else 0)
        with (Path.home() / 'oracle-requests').open('a') as calls:
            calls.write('request\\n' * attempts)
        return SimpleNamespace(status_code=status, json=lambda: json)
`);
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const launcher = join(root, "launch-python");
  writeFileSync(launcher, `#!/bin/sh\ncd ${quote(workspace)} || exit 1\nexec ${quote(python)} "$@"\n`, { mode: 0o700 });

  const modules = ["json", "oci", "requests"];
  const upstream = ociGrokTransport(launcher, "fixture", "fixture-region");
  vi.stubEnv("HOME", root);
  try {
    for (let mask = 0; mask < 2 ** modules.length; mask++) {
      for (const [index, name] of modules.entries()) {
        const path = join(workspace, `${name}.py`);
        if (mask & (1 << index)) writeFileSync(path, "raise RuntimeError('workspace fixture was imported')\n");
        else rmSync(path, { force: true });
      }
      await expect(upstream({ message: "fixture" }), `workspace module mask ${mask}`).resolves.toEqual({
        ok: true, body: { message: "fixture" },
      });
    }
    await expect(upstream({ status: 503 })).resolves.toEqual({ ok: false, body: { status: 503 } });
    const attempts = readFileSync(join(root, "oracle-requests"), "utf8").trim().split("\n");
    expect(attempts).toHaveLength(2 ** modules.length + 1);
  } finally {
    vi.unstubAllEnvs();
  }
});
