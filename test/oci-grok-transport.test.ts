import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { ociGrokCommand } from "../src/commands/oci-grok.js";
import * as gateway from "../src/oci-grok-gateway.js";
import { ociGrokTransport } from "../src/oci-grok-transport.js";
import { useSandbox } from "./helpers.js";

const sandbox = useSandbox("oci-grok-transport");
const hasPython = process.platform !== "win32" &&
  spawnSync("python3", ["-I", "--version"], { stdio: "ignore" }).status === 0;

function fakePython() {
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
  writeFileSync(join(installed, "oci.py"), `from pathlib import Path
from types import SimpleNamespace

def load_profile(*, profile_name):
    assert profile_name == 'fixture'
    return dict(tenancy='', user='', fingerprint='')

config = SimpleNamespace(from_file=load_profile)
def make_signer(*args, **kwargs):
    if (Path.home() / 'unusable-signer').exists():
        raise ValueError('private signer error')
    return None

signer = SimpleNamespace(Signer=make_signer)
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

  return { root, workspace, installed, launcher };
}

it.skipIf(!hasPython)("uses installed dependencies, sends once, and ignores Python files in the launch directory", async () => {
  const { root, workspace, launcher } = fakePython();
  const modules = ["json", "oci", "requests"];
  const transport = ociGrokTransport(launcher, "fixture", "fixture-region");
  vi.stubEnv("HOME", root);
  try {
    await transport.preflight();
    expect(() => readFileSync(join(root, "oracle-requests"))).toThrow();
    for (let mask = 0; mask < 2 ** modules.length; mask++) {
      for (const [index, name] of modules.entries()) {
        const path = join(workspace, `${name}.py`);
        if (mask & (1 << index)) writeFileSync(path, "raise RuntimeError('workspace fixture was imported')\n");
        else rmSync(path, { force: true });
      }
      await expect(transport.send({ message: "fixture" }), `workspace module mask ${mask}`).resolves.toEqual({
        ok: true, body: { message: "fixture" },
      });
    }
    await expect(transport.send({ status: 503 })).resolves.toEqual({ ok: false, body: { status: 503 } });
    const attempts = readFileSync(join(root, "oracle-requests"), "utf8").trim().split("\n");
    expect(attempts).toHaveLength(2 ** modules.length + 1);
  } finally {
    vi.unstubAllEnvs();
  }
});

it.skipIf(!hasPython).each(["oci.py", "requests.py", "signer"])(
  "refuses to start without usable %s and leaves the ledger intact",
  async (failure) => {
    const { root, installed, launcher } = fakePython();
    if (failure === "signer") writeFileSync(join(root, "unusable-signer"), "");
    else rmSync(join(installed, failure));
    const settings = {
      HOME: root,
      OCI_GROK_PYTHON: launcher,
      OCI_GROK_PROFILE: "fixture",
      OCI_GROK_REGION: "us-fixture-1",
      OCI_GROK_COMPARTMENT: "ocid1.compartment.oc1..fixture",
      OCI_GROK_AETHEROPS_KEY: "a".repeat(32),
      OCI_GROK_PENTFORGE_KEY: "p".repeat(32),
    };
    for (const [key, value] of Object.entries(settings)) vi.stubEnv(key, value);
    const createGateway = vi.spyOn(gateway, "createOciGrokGateway").mockImplementation(() => {
      throw new Error("startup opened the gateway before validating the transport");
    });
    try {
      await ociGrokCommand(["init-budget"]);
      const budget = join(process.env.XDG_STATE_HOME!, "llm-router-axi", "oci-grok-budget.sqlite");
      const files = [budget, `${budget}.continuity`];
      const before = files.map((path) => readFileSync(path));
      await expect(ociGrokCommand(["serve"])).rejects.toThrow(/^OCI Grok transport setup failed$/);
      expect(createGateway).not.toHaveBeenCalled();
      expect(files.map((path) => readFileSync(path))).toEqual(before);
      expect(() => readFileSync(join(root, "oracle-requests"))).toThrow();
    } finally {
      createGateway.mockRestore();
      vi.unstubAllEnvs();
    }
  },
);
