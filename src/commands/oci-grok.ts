import { once } from "node:events";
import { join } from "node:path";

import { AxiError } from "axi-sdk-js";

import { stateDir } from "../policy/index.js";
import { toon } from "../render.js";
import { ociGrokBudgetReady, recordOciGrokBilled } from "../oci-grok-budget.js";
import { createOciGrokGateway, initializeOciGrokBudget } from "../oci-grok-gateway.js";
import { ociGrokTransport } from "../oci-grok-transport.js";

const LISTENER = "127.0.0.1";
const PORT = 4000;

const HELP = `usage: llm-router-axi oci-grok <init-budget|record-billed|serve>
description: Serve the existing OpenCode OCI Grok route with a shared $90 lifetime budget.
commands[3]:
  init-budget   create the private ledger once; never overwrite an existing ledger
  record-billed --usd <cumulative-usd>   raise the billed floor of a stopped, restored ledger
  serve         listen in the foreground on 127.0.0.1:4000; press Ctrl-C to stop
settings:
  OCI_GROK_PROFILE       required OCI SDK API-key authentication profile name
  OCI_GROK_REGION        required OCI commercial region
  OCI_GROK_COMPARTMENT   required OCI compartment OCID
  OCI_GROK_AETHEROPS_KEY and OCI_GROK_PENTFORGE_KEY   distinct local bearer keys
  OCI_GROK_PYTHON        interpreter with OCI SDK and requests (default python3)
examples:
  llm-router-axi oci-grok init-budget
  llm-router-axi oci-grok record-billed --usd 85.50
  llm-router-axi oci-grok serve
`;

export async function ociGrokCommand(args: string[]): Promise<string> {
  const [command, ...rest] = args;
  if ((args.length === 1 && command === "--help") ||
      (rest.length === 1 && rest[0] === "--help" &&
        (command === "init-budget" || command === "record-billed" || command === "serve"))) return HELP;
  const budgetPath = join(stateDir(), "oci-grok-budget.sqlite");
  if (command === "record-billed") {
    const [flag, amount] = rest;
    if (rest.length !== 2 || flag !== "--usd" || !amount || !/^\d+(?:\.\d{1,6})?$/.test(amount)) {
      throw new AxiError("record-billed requires a nonnegative decimal USD amount with up to six decimal places", "VALIDATION_ERROR", [HELP]);
    }
    const [whole, fraction = ""] = amount.split(".");
    const billed = Number(whole + fraction.padEnd(6, "0"));
    if (!Number.isSafeInteger(billed)) throw new AxiError("billed amount is too large", "VALIDATION_ERROR", [HELP]);
    try {
      recordOciGrokBilled(budgetPath, billed);
      return toon({ recorded: true });
    } catch {
      throw new AxiError("could not record billed spend in the existing ledger", "OCI_GROK_BUDGET_UNAVAILABLE");
    }
  }
  if (rest.length > 0 || (command !== "init-budget" && command !== "serve")) {
    throw new AxiError("expected exactly one OCI Grok operation", "VALIDATION_ERROR", [HELP]);
  }
  if (command === "init-budget") {
    try {
      initializeOciGrokBudget(budgetPath);
      return toon({ initialized: true, lifetimeLimitUsd: 90 });
    } catch {
      throw new AxiError("could not create a new OCI Grok ledger; no existing ledger was overwritten", "OCI_GROK_BUDGET_UNAVAILABLE");
    }
  }

  const profile = process.env.OCI_GROK_PROFILE;
  const region = process.env.OCI_GROK_REGION;
  const compartment = process.env.OCI_GROK_COMPARTMENT;
  const aetherops = process.env.OCI_GROK_AETHEROPS_KEY;
  const pentforge = process.env.OCI_GROK_PENTFORGE_KEY;
  const keyPattern = /^[A-Za-z0-9_-]{32,}$/;
  if (!profile?.trim() || !region || !/^[a-z]{2}-[a-z]+-\d+$/.test(region) || !compartment ||
      !/^ocid1\.(compartment|tenancy)\.oc1\.\.[a-z0-9]+$/.test(compartment) ||
      !aetherops || !pentforge || !keyPattern.test(aetherops) || !keyPattern.test(pentforge) || aetherops === pentforge) {
    throw new AxiError("OCI Grok settings are missing or invalid", "VALIDATION_ERROR", [HELP]);
  }
  try {
    if (!ociGrokBudgetReady(budgetPath)) throw new Error("budget full");
  } catch {
    throw new AxiError("OCI Grok ledger is unavailable or at its lifetime limit", "OCI_GROK_BUDGET_UNAVAILABLE", [
      "Check the existing ledger; do not replace it or reinitialize a budget with prior spend",
    ]);
  }
  const transport = ociGrokTransport(process.env.OCI_GROK_PYTHON || "python3", profile, region);
  try {
    await transport.preflight();
  } catch {
    throw new AxiError("OCI Grok transport setup failed", "OCI_GROK_TRANSPORT_UNAVAILABLE", [
      "Check the configured Python interpreter, OCI SDK, requests and OCI API-key profile",
    ]);
  }
  const server = createOciGrokGateway({
    budgetPath,
    compartment,
    keys: { aetherops, pentforge },
    upstream: transport.send,
  });
  try {
    server.listen(PORT, LISTENER);
    await once(server, "listening");
  } catch {
    throw new AxiError("could not listen on 127.0.0.1:4000", "OCI_GROK_LISTENER_UNAVAILABLE");
  }
  const stop = () => server.close();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await once(server, "close");
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
  return "";
}
