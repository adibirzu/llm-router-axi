import { Ajv, type ErrorObject } from "ajv";

import { POLICY_SCHEMA } from "./schema.js";
import { identityRefusal } from "../dispatch-profiles.js";
import { isCloudGatewayUrl, isCloudProbePath, matchesCustomPrefix, modelAllowed, requiresMeteredOpencodeBinding } from "../metered-opencode.js";
import { CLOUD_PROVIDER, CUSTOM_OPENCODE_PROVIDER } from "../selector.js";
import { collectVerifiedLocalModels, isMeteredLocalPrefix } from "../local-discovery.js";
import { resolveLaneCandidates } from "./resolve.js";
import type { Candidate, Policy } from "./types.js";

export interface PolicyIssue {
  /** JSON pointer to the offending value, or `(root)`. */
  path: string;
  message: string;
}

export type PolicyValidation =
  | { ok: true; policy: Policy }
  | { ok: false; issues: PolicyIssue[] };

const ajv = new Ajv({ allErrors: true, strict: false });
const validateShape = ajv.compile(POLICY_SCHEMA);

export interface ValidatePolicyOptions {
  /** Defer non-reserved local-prefix verification until runtime usage discovery is loaded. */
  deferLocalPrefixCheck?: boolean;
  /** Pre-collected lowercased local model ids verified by OpenCode config or discovery. */
  verifiedLocalModels?: ReadonlySet<string>;
}

/**
 * Validate a parsed policy object. Two layers:
 *
 * 1. JSON Schema shape (`policy.schema.json`) — types, ranges, enums, and
 *    `additionalProperties: false` so a typo is refused rather than ignored.
 * 2. Integrity the schema cannot express — every candidate group name a
 *    lane, seat, or project references must be declared under
 *    `candidateGroups`, and every candidate's harness, provider, and model
 *    must form an identity that can launch.
 */
export function validatePolicy(
  value: unknown,
  options: ValidatePolicyOptions = {},
): PolicyValidation {
  const issues: PolicyIssue[] = [];

  if (!validateShape(value)) {
    for (const error of validateShape.errors ?? []) {
      issues.push(toIssue(error));
    }
  }

  if (issues.length === 0) {
    issues.push(...checkGroupReferences(value as Policy));
    issues.push(...checkCandidateIdentities(value as Policy, options));
    issues.push(...checkPrivateGateways(value as Policy));
    issues.push(...checkGatewayUrls(value as Policy));
    issues.push(...checkFallbacks(value as Policy & { _model_fallback?: Record<string, string[]> }));
    issues.push(...checkDailyCeiling(value as Policy));
    issues.push(...checkAdmissionHolds(value as Policy));
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }
  return { ok: true, policy: value as Policy };
}

function toIssue(error: ErrorObject): PolicyIssue {
  const path = error.instancePath.length > 0 ? error.instancePath : "(root)";
  const params = error.params as Record<string, unknown>;
  let detail = "";

  switch (error.keyword) {
    case "additionalProperties":
      detail = ` (unexpected property "${String(params.additionalProperty)}")`;
      break;
    case "required":
      detail = ` (missing required property "${String(params.missingProperty)}")`;
      break;
    case "enum": {
      const allowed = Array.isArray(params.allowedValues)
        ? params.allowedValues.join(" | ")
        : "";
      detail = ` (expected one of: ${allowed})`;
      break;
    }
    case "const":
      detail = ` (expected ${JSON.stringify(params.allowedValue)})`;
      break;
    case "minimum":
      detail = ` (must be >= ${String(params.limit)})`;
      break;
    case "maximum":
      detail = ` (must be <= ${String(params.limit)})`;
      break;
    case "propertyNames":
      detail = ` (invalid property name "${String(params.propertyName)}")`;
      break;
    case "minLength":
    case "minItems":
    case "minProperties":
      detail = ` (must have at least ${String(params.limit)})`;
      break;
    default:
      break;
  }

  return { path, message: `${error.message ?? "is invalid"}${detail}` };
}

/**
 * The in-run step-down rules the JSON Schema cannot express: the legacy alias
 * may not shadow the canonical key, and a cyclic lane needs at least two model
 * ids or the wrap would be a no-op. These mirror fm-dispatch-select.mjs's
 * `validate-model-fallback` so the router and firstmate refuse the same files.
 */
function checkFallbacks(
  policy: Policy & { _model_fallback?: Record<string, string[]> },
): PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  if (policy.modelFallback !== undefined && policy._model_fallback !== undefined) {
    issues.push({
      path: "/_model_fallback",
      message: "modelFallback and its legacy alias _model_fallback cannot both be declared",
    });
    return issues;
  }
  const chains = policy.modelFallback ?? policy._model_fallback ?? {};
  for (const harness of policy.modelFallbackCycles ?? []) {
    const chain = chains[harness];
    if (!Array.isArray(chain) || chain.length < 2) {
      issues.push({
        path: `/modelFallbackCycles`,
        message: `modelFallbackCycles requires a modelFallback chain with at least two model ids: ${harness}`,
      });
    }
  }
  return issues;
}

type ChainEntry = string | Candidate;

/**
 * Visit every entry of every candidate chain in the policy (kind lanes, seats,
 * project rules, and the project overrides an expiry reverts to) with its JSON
 * pointer. A string entry is a group reference; an object entry is an inline
 * candidate. Expiry overrides are walked too (CodeRabbit CR-I/12, CR-I/13):
 * after `effectiveThrough` they become the project rule, so a dangling group
 * or an unrestricted inline candidate there would activate exactly like a base
 * one.
 */
function forEachChainEntry(
  policy: Policy,
  visit: (entry: ChainEntry, path: string) => void,
): void {
  const walk = (chain: ChainEntry[] | undefined, base: string): void => {
    chain?.forEach((entry, index) => visit(entry, `${base}/${index}`));
  };
  for (const [kind, lanes] of Object.entries(policy.kinds)) {
    for (const difficulty of ["easy", "medium", "hard"] as const) {
      walk(lanes[difficulty].candidates, `/kinds/${kind}/${difficulty}/candidates`);
    }
  }
  for (const [seat, routing] of Object.entries(policy.seats ?? {})) {
    walk(routing.candidates, `/seats/${seat}/candidates`);
    for (const [difficulty, tier] of Object.entries(routing.tiers ?? {})) {
      walk(tier.candidates, `/seats/${seat}/tiers/${difficulty}/candidates`);
    }
  }
  for (const [slug, project] of Object.entries(policy.projects ?? {})) {
    if (project.candidateGroup !== undefined) {
      visit(project.candidateGroup, `/projects/${slug}/candidateGroup`);
    }
    walk(project.candidates, `/projects/${slug}/candidates`);
  }
  for (const [slug, override] of Object.entries(policy.dailyQuotaCeiling?.afterExpiry?.projects ?? {})) {
    if (override.candidateGroup !== undefined) {
      visit(override.candidateGroup, `/dailyQuotaCeiling/afterExpiry/projects/${slug}/candidateGroup`);
    }
    walk(override.candidates, `/dailyQuotaCeiling/afterExpiry/projects/${slug}/candidates`);
  }
}

function checkGroupReferences(policy: Policy): PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  const groups = new Set(Object.keys(policy.candidateGroups));
  forEachChainEntry(policy, (entry, path) => {
    if (typeof entry === "string" && !groups.has(entry)) {
      issues.push({
        path,
        message: `references unknown candidate group "${entry}" (declare it under candidateGroups)`,
      });
    }
  });
  if (issues.length === 0) issues.push(...checkProjectFences(policy));
  return issues;
}

function isDeferrablePrefixRefusal(model: string | undefined): boolean {
  const segments = (model ?? "").trim().toLowerCase().split("/");
  const name = segments.pop() ?? "";
  if (name === "" || segments.length !== 1) return false;
  return !isMeteredLocalPrefix(segments[0] as string);
}

/**
 * Identities that could never launch: a native harness on another harness's
 * provider, or a metered model on the unmetered local provider. `route` would
 * refuse the same candidate, but only when a lane reached it.
 */
export function checkCandidateIdentities(
  policy: Policy,
  options: ValidatePolicyOptions = {},
): PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  const verifiedLocalModels = options.verifiedLocalModels ?? collectVerifiedLocalModels(undefined);
  const check = (candidate: Candidate, path: string): void => {
    issues.push(...checkMeteredOpencodeBindings(policy, candidate, path));
    if (candidate.localEndpoint !== undefined && candidate.provider !== "local") {
      issues.push({
        path: `${path}/localEndpoint`,
        message: 'localEndpoint is only valid when provider is "local"',
      });
    }
    const refusal = identityRefusal(candidate.harness, candidate.provider, candidate.model, {
      ...(candidate.localEndpoint !== undefined ? { localEndpoint: candidate.localEndpoint } : {}),
      verifiedLocalModels,
    });
    if (refusal) {
      // When deferring only discovery-backed local prefixes, still fail fast
      // on reserved prefixes, invalid endpoints, and proprietary cloud families.
      const deferrable =
        options.deferLocalPrefixCheck === true &&
        candidate.provider === "local" &&
        candidate.localEndpoint === undefined &&
        /^provider local cannot run a metered model \([^/]+\/ prefix\)$/.test(refusal);
      if (!deferrable || !isDeferrablePrefixRefusal(candidate.model)) {
        issues.push({ path, message: refusal });
      }
    }
    if (candidate.approvalPolicy === "auto-approve" && candidate.worktreeOnly !== true) {
      issues.push({
        path,
        message:
          "approvalPolicy auto-approve requires worktreeOnly: true (auto-approve is admitted only inside isolated worktrees)",
      });
    }
    if (candidate.unknownQuota?.allow === true && candidate.worktreeOnly !== true) {
      issues.push({
        path,
        message:
          "unknownQuota allow requires worktreeOnly: true (the unknown-quota lane is admitted only inside isolated worktrees)",
      });
    }
  };
  for (const [name, group] of Object.entries(policy.candidateGroups)) {
    group.forEach((candidate, index) => check(candidate, `/candidateGroups/${name}/${index}`));
  }
  forEachChainEntry(policy, (entry, path) => {
    if (typeof entry !== "string") check(entry, path);
  });
  return issues;
}

function checkGatewayUrls(policy: Policy): PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  const modelInfoUrl = policy.localGateway?.modelInfoUrl;
  if (modelInfoUrl !== undefined && !isCloudGatewayUrl(modelInfoUrl)) {
    issues.push({
      path: "/localGateway/modelInfoUrl",
      message: "must be an http(s) loopback or Tailscale URL without credentials, query, or fragment",
    });
  }
  for (const [name, gateway] of Object.entries(policy.cloudGateways ?? {})) {
    const path = `/cloudGateways/${name}`;
    if (!isCloudGatewayUrl(gateway.baseUrl)) {
      issues.push({
        path: `${path}/baseUrl`,
        message: "must be an http(s) loopback or Tailscale URL without credentials, query, or fragment",
      });
    }
    for (const field of ["healthPath", "modelsPath"] as const) {
      const probePath = gateway[field];
      if (probePath !== undefined && !isCloudProbePath(probePath)) {
        issues.push({ path: `${path}/${field}`, message: "must be a gateway path beginning with a single slash" });
      }
    }
  }

  return issues;
}

function checkMeteredOpencodeBindings(policy: Policy, candidate: Candidate, path: string): PolicyIssue[] {
  const { cloudGateway, customProvider, model, provider } = candidate;
  const issues: PolicyIssue[] = [];
  if (
    (provider === "opencode" || provider === "opencode-go") &&
    model && requiresMeteredOpencodeBinding(policy, model)
  ) {
    issues.push({ path: `${path}/model`, message: "model requires a metered OpenCode provider binding" });
  }
  if (provider === CLOUD_PROVIDER) {
    if (!cloudGateway?.trim()) {
      issues.push({ path: `${path}/cloudGateway`, message: "provider litellm-cloud requires a cloudGateway" });
    } else {
      const gateways = policy.cloudGateways;
      const gateway = gateways && Object.hasOwn(gateways, cloudGateway) ? gateways[cloudGateway] : undefined;
      if (!gateway) {
        issues.push({ path: `${path}/cloudGateway`, message: "references an unknown cloud gateway in cloudGateways" });
      } else if (model?.trim() && !modelAllowed(gateway, model)) {
        issues.push({ path: `${path}/model`, message: "model is not allowed by the cloud gateway" });
      }
    }
  } else if (cloudGateway !== undefined) {
    issues.push({ path: `${path}/cloudGateway`, message: 'cloudGateway requires provider "litellm-cloud"' });
  }

  if (provider === CUSTOM_OPENCODE_PROVIDER) {
    if (!customProvider?.trim()) {
      issues.push({ path: `${path}/customProvider`, message: "provider opencode-custom requires a customProvider" });
    } else {
      const providers = policy.customProviders;
      const config = providers && Object.hasOwn(providers, customProvider) ? providers[customProvider] : undefined;
      if (!config) {
        issues.push({ path: `${path}/customProvider`, message: "references an unknown custom provider in customProviders" });
      } else if (model?.trim() && !matchesCustomPrefix(config, model)) {
        issues.push({ path: `${path}/model`, message: "model must use the custom provider prefix followed by a model ID" });
      } else if (model?.trim() && !modelAllowed(config, model)) {
        issues.push({ path: `${path}/model`, message: "model is not allowed by the custom provider" });
      }
    }
  } else if (customProvider !== undefined) {
    issues.push({ path: `${path}/customProvider`, message: 'customProvider requires provider "opencode-custom"' });
  }
  return issues;
}

/**
 * A candidate whose `privateGateway` names a gateway that does not exist, or
 * whose provider/harness/model could never ride one, can never launch. The
 * schema only shapes the file; these checks name the mismatch in words.
 */
function checkPrivateGateways(policy: Policy): PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  const check = (candidate: Candidate, path: string): void => {
    const gatewayName = candidate.privateGateway;
    if (gatewayName === undefined) return;
    const gateway = policy.privateGateways?.[gatewayName];
    if (gateway === undefined) {
      issues.push({
        path,
        message: `references unknown private gateway "${gatewayName}" (declare it under privateGateways)`,
      });
    }
    if (candidate.provider !== "local") {
      issues.push({
        path,
        message: `private gateway candidate requires provider "local"`,
      });
    }
    if (candidate.harness !== "opencode" && candidate.harness !== "local") {
      issues.push({
        path,
        message: `private gateway candidate requires harness "opencode" or "local"`,
      });
    }
    if (gateway !== undefined && candidate.model !== gateway.alias) {
      issues.push({
        path,
        message: `private gateway candidate model must equal the gateway alias "${gateway.alias}"`,
      });
    }
  };
  for (const [name, group] of Object.entries(policy.candidateGroups)) {
    group.forEach((candidate, index) => check(candidate, `/candidateGroups/${name}/${index}`));
  }
  forEachChainEntry(policy, (entry, path) => {
    if (typeof entry !== "string") check(entry, path);
  });
  return issues;
}

/**
 * A project that declares its own chain and fences every harness in it could
 * never route anything. Lanes and seats are not checked here: the same fence
 * legitimately empties some of them and leaves others standing.
 */
function checkProjectFences(policy: Policy): PolicyIssue[] {
  const issues: PolicyIssue[] = [];
  for (const [slug, project] of Object.entries(policy.projects ?? {})) {
    const fenced = project.excludeHarnesses ?? [];
    const own = project.candidateGroup ? [project.candidateGroup] : project.candidates;
    if (fenced.length === 0 || !own) continue;
    const chain = resolveLaneCandidates(policy, { effort: "medium", candidates: own });
    if (chain.every((candidate) => fenced.includes(candidate.harness))) {
      issues.push({
        path: `/projects/${slug}/excludeHarnesses`,
        message: "excludes every candidate of the project's own chain",
      });
    }
  }
  return issues;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** A `YYYY-MM-DD` string that names a real calendar day, not just its shape. */
function isRealDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return false;
  return new Date(parsed).toISOString().slice(0, 10) === value;
}

function checkDailyCeiling(policy: Policy): PolicyIssue[] {
  const ceiling = policy.dailyQuotaCeiling;
  if (!ceiling) return [];
  const issues: PolicyIssue[] = [];
  try {
    // RangeError on an unknown IANA timezone.
    new Intl.DateTimeFormat("en-GB", { timeZone: ceiling.timezone });
  } catch {
    issues.push({
      path: "/dailyQuotaCeiling/timezone",
      message: `is not a valid IANA timezone: ${ceiling.timezone}`,
    });
  }
  if (!isRealDate(ceiling.effectiveThrough)) {
    issues.push({
      path: "/dailyQuotaCeiling/effectiveThrough",
      message: `is not a real calendar date (YYYY-MM-DD): ${ceiling.effectiveThrough}`,
    });
  }
  if (ceiling.effectiveFrom !== undefined) {
    if (!isRealDate(ceiling.effectiveFrom)) {
      issues.push({
        path: "/dailyQuotaCeiling/effectiveFrom",
        message: `is not a real calendar date (YYYY-MM-DD): ${ceiling.effectiveFrom}`,
      });
    } else if (isRealDate(ceiling.effectiveThrough) && ceiling.effectiveFrom > ceiling.effectiveThrough) {
      issues.push({
        path: "/dailyQuotaCeiling/effectiveFrom",
        message: "is after effectiveThrough; the ceiling would never be enforced",
      });
    }
  }
  if (ceiling.onExpiry === "revert-policy" && !ceiling.afterExpiry) {
    issues.push({
      path: "/dailyQuotaCeiling/onExpiry",
      message: "revert-policy requires afterExpiry overrides to revert to",
    });
  }
  const seenIdentities = new Map<string, string>();
  for (const [id, account] of Object.entries(ceiling.accounts ?? {})) {
    for (const name of [account.provider, ...(account.aliases ?? [])]) {
      const existing = seenIdentities.get(name);
      if (existing !== undefined) {
        issues.push({
          path: `/dailyQuotaCeiling/accounts/${id}`,
          message: `telemetry identity "${name}" is already claimed by account ${existing}`,
        });
      } else {
        seenIdentities.set(name, id);
      }
    }
  }
  return issues;
}

function checkAdmissionHolds(policy: Policy): PolicyIssue[] {
  const holds = policy.admissionHolds?.holds;
  if (!holds) return [];
  const issues: PolicyIssue[] = [];
  const accountIds = new Set(Object.keys(policy.dailyQuotaCeiling?.accounts ?? {}));
  for (const [id, hold] of Object.entries(holds)) {
    if (!hold || typeof hold !== "object") continue;
    if (!hold.noAutoExpiry) {
      issues.push({
        path: `/admissionHolds/holds/${id}/noAutoExpiry`,
        message: "must be true: manual holds never auto-expire",
      });
    }
    // An account-targeted hold compares its target against a configured
    // account id, so a typo would silently never match. Validate the
    // reference against the policy's own account keys — even when the ceiling
    // is disabled, since holds stay effective while the cap is off
    // (CodeRabbit CR-I/14).
    const targetAccountId = hold.target?.accountId;
    if (targetAccountId !== undefined && !accountIds.has(targetAccountId)) {
      issues.push({
        path: `/admissionHolds/holds/${id}/target/accountId`,
        message: `references unknown account "${targetAccountId}" (declare it under dailyQuotaCeiling.accounts)`,
      });
    }
  }
  return issues;
}
