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
  local: ["local", "litellm"],
};

const FAMILY_BY_ALIAS: ReadonlyMap<string, Family> = new Map(
  FAMILY_VALUES.flatMap((family) =>
    FAMILY_ALIASES[family].map((alias) => [alias, family] as const),
  ),
);

/** The family a vendor name or alias belongs to, if any. */
export function normalizeFamily(name: string): Family | undefined {
  return FAMILY_BY_ALIAS.get(name.trim().toLowerCase());
}

/**
 * Families named inside identity strings such as `opencode-go/qwen3.8-flash`
 * or `claude_gpt_5h`, in first-seen order. Each string splits on punctuation
 * and a token is matched on its leading letters, so `gpt5` reads as `gpt`.
 */
function familiesIn(texts: Array<string | undefined>): Family[] {
  const found: Family[] = [];
  for (const text of texts) {
    for (const token of (text ?? "").toLowerCase().split(/[^a-z0-9]+/)) {
      const family = FAMILY_BY_ALIAS.get(/^[a-z]+/.exec(token)?.[0] ?? "");
      if (family && !found.includes(family)) found.push(family);
    }
  }
  return found;
}

export interface CandidateIdentity {
  harness: string;
  provider: string;
  model?: string;
  pool?: string;
  poolWindows?: string[];
}

/**
 * Every vendor family a candidate belongs to. The harness and provider always
 * count. The model adds the vendor it names; when it names none, the pool the
 * candidate draws on stands in, so an `agy` candidate on the shared
 * Claude/GPT pool with no recognisable model counts as both rather than as
 * neither.
 */
export function candidateFamilies(identity: CandidateIdentity): Family[] {
  const fromModel = familiesIn([identity.model]);
  const fromPool = fromModel.length > 0
    ? []
    : familiesIn([identity.pool, ...(identity.poolWindows ?? [])]);
  return [
    ...new Set([
      ...familiesIn([identity.harness, identity.provider]),
      ...fromModel,
      ...fromPool,
    ]),
  ];
}
