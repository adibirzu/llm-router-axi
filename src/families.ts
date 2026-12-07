/**
 * Vendor families: whose model does the work. Cross-family review needs the
 * reviewer to come from a different vendor than the author, and a harness is
 * not enough to tell: Antigravity (`agy`) can run a Claude or GPT model. A
 * candidate therefore belongs to every family its harness, provider, and
 * model name, and an exclusion drops it when any of them matches.
 */
export const FAMILY_VALUES = [
  "claude",
  "codex",
  "gemini",
  "grok",
  "cursor",
  "opencode",
  "mistral",
  "zai",
  "local",
] as const;

export type Family = (typeof FAMILY_VALUES)[number];

/** Every name a family answers to; the first is the family itself. */
export const FAMILY_ALIASES: Readonly<Record<Family, readonly string[]>> = {
  claude: ["claude", "anthropic"],
  codex: ["codex", "openai", "gpt", "chatgpt"],
  gemini: ["gemini", "agy", "google", "antigravity"],
  grok: ["grok", "xai"],
  cursor: ["cursor"],
  opencode: ["opencode"],
  mistral: ["mistral"],
  zai: ["zai"],
  local: ["local", "litellm"],
};

const FAMILY_BY_ALIAS = byName(FAMILY_ALIASES);

/**
 * The names a model id or a pool uses for the vendor whose model runs. This
 * is narrower than the alias table on purpose: `agy`, `opencode`, and
 * `cursor` name a harness, and a harness prefix inside a model id
 * (`agy/opus-5-5-high`) says nothing about whose model it is.
 */
const MODEL_VENDOR_BY_NAME = byName({
  claude: ["claude", "anthropic", "opus", "sonnet", "haiku", "fable"],
  codex: ["codex", "openai", "gpt", "chatgpt", "o1", "o3", "o4", "sol", "terra"],
  gemini: ["gemini", "google"],
  grok: ["grok", "xai"],
  // Mistral's own model lines. `zai` is deliberately absent here: a Vibe run
  // hosting `zai-glm-*` is GLM hardware, not a Mistral model, so the model id
  // alone never claims the mistral family (candidateFamilies still adds it
  // for the harness and provider under the any-match rule, which errs closed
  // in cross-family review). The zai family keys on the `zai` prefix only, so
  // local models whose names merely contain "glm" (adi-glm53-flash-exl3) stay
  // local.
  mistral: ["mistral", "devstral", "codestral", "ministral", "pixtral", "mixtral"],
  zai: ["zai"],
  local: ["local", "litellm"],
});

/**
 * Families whose model lines are open-weight and routinely self-hosted on
 * local gateways. Naming one of them in a model id does not make a
 * `provider: local` route metered: `ollama/ministral-3:14b` or
 * `vllm/mixtral-8x7b` run on the fleet's own hardware. Proprietary families
 * (claude, codex, gemini, grok, ...) still disqualify a local candidate.
 */
export const SELF_HOSTABLE_FAMILIES: ReadonlySet<Family> = new Set(["local", "mistral", "zai"]);

/**
 * Model lines inside the self-hostable families that exist only as hosted API
 * endpoints — no open weights to self-serve — so naming one on the local
 * provider is still a metered route (`litellm/mistral-large-4-0` skips no
 * telemetry or reserve). The open-weight lines (`mistral-7b`, `mixtral`,
 * `ministral`, `devstral`, `codestral`, `pixtral`, `zai-glm-*`) stay local.
 */
export const API_ONLY_MODEL_LINES = ["mistral-large", "mistral-medium", "mistral-small"] as const;

function byName(
  table: Readonly<Partial<Record<Family, readonly string[]>>>,
): ReadonlyMap<string, Family> {
  return new Map(
    Object.entries(table).flatMap(([family, names]) =>
      names.map((name) => [name, family as Family] as const),
    ),
  );
}

/** The family a vendor name or alias belongs to, if any. */
export function normalizeFamily(name: string): Family | undefined {
  return FAMILY_BY_ALIAS.get(name.trim().toLowerCase());
}

/**
 * Families named inside identity strings such as `opencode-go/qwen3.8-flash`
 * or `claude_gpt_5h`, in first-seen order. Each string splits on punctuation;
 * a token matches whole (`o3`) or on its leading letters (`gpt5` as `gpt`).
 */
function familiesIn(
  texts: Array<string | undefined>,
  names: ReadonlyMap<string, Family>,
): Family[] {
  const found: Family[] = [];
  for (const text of texts) {
    for (const token of (text ?? "").toLowerCase().split(/[^a-z0-9]+/)) {
      const family = names.get(token) ?? names.get(/^[a-z]+/.exec(token)?.[0] ?? "");
      if (family && !found.includes(family)) found.push(family);
    }
  }
  return found;
}

/**
 * Every family a bare model name points at: the vendor it names, plus any
 * harness or vendor alias in it. This is the widest reading, for a caller
 * that must rule a metered route out rather than attribute one. It is the
 * same table candidate families are read from, so a name cannot be one
 * vendor's model when selecting and no vendor's when admitting.
 */
export function modelFamilies(model: string): Family[] {
  return [
    ...new Set([
      ...familiesIn([model], MODEL_VENDOR_BY_NAME),
      ...familiesIn([model], FAMILY_BY_ALIAS),
    ]),
  ];
}

export interface CandidateIdentity {
  harness: string;
  provider: string;
  model?: string;
  /**
   * Every pool name and window id the candidate may draw on: its declared
   * pool, or, when it declares none, all of its provider's pools.
   */
  pools?: string[];
}

/**
 * Every vendor family a candidate belongs to. The harness and provider always
 * count. The model adds the vendor it names. When the model names none (it
 * is omitted, unrecognised, or only repeats a harness prefix), the candidate
 * counts as every vendor its pools can serve: an `agy` candidate on the
 * shared Claude/GPT pool, or one with no model and no pool at all, could be
 * running any of them, so it is treated as all of them.
 */
export function candidateFamilies(identity: CandidateIdentity): Family[] {
  const named = familiesIn([identity.model], MODEL_VENDOR_BY_NAME);
  const served = named.length > 0 ? named : familiesIn(identity.pools ?? [], MODEL_VENDOR_BY_NAME);
  return [
    ...new Set([
      ...familiesIn([identity.harness, identity.provider], FAMILY_BY_ALIAS),
      ...served,
    ]),
  ];
}
