import { parseArgs } from "../args.js";
import { DESCRIPTOR_FLAGS, parseDescriptor, SEAT_VALUES } from "./descriptor.js";
import { evaluateDescriptor } from "./evaluate.js";
import { candidateRows, tabular } from "./route.js";
import { helpBlock, toon } from "../render.js";

export const EXPLAIN_HELP = `usage: llm-router-axi explain --kind <kind> --difficulty <level> [--surface <surface>] [flags]
       llm-router-axi explain --seat <seat> [--difficulty <level>] [--exclude-family <vendor>] [flags]
       llm-router-axi explain --project <slug> [flags]         (defaults to ship/medium)
description: Show why each policy candidate was accepted or rejected.
inputs:
  --kind <ship|scout|review|architecture|admin>
  --difficulty <easy|medium|hard>
  --surface <backend|frontend|docs|infra|mixed>
  --size <changed-lines>   optional size hint
  --needs <a,b,c>          optional capability needs
  --project <name>         optional project policy slug
  --seat <${SEAT_VALUES.join("|")}>
                           explain a seat lane; --kind is not needed and --difficulty picks a tier
  --exclude-family <vendor[,vendor]>
                           skip candidates in these vendor families; required for critic and grader
  --allow-xhigh            lift the xhigh loop guard (lead, worker, critic)
  --allow-advanced         authorize advancedOnly providers on allowed kinds/seats at non-default difficulties
  --usage-json <path>      usage telemetry fixture instead of usage-axi
  --now <epoch>            fix the current epoch second (test seam)
  --json                   emit the same table as JSON
outputs:
  TOON candidates[]: rank (1-based chain position), harness, provider, pool, model, decision (eligible|refused), reason
    when any candidate matched a closing-reset surplus, every row also carries
    expiringSurplus, surplusWindow, surplusRemaining, surplusHours, surplusReason
    a lane skipped by a 429-derived cooldown also carries cooldown: "429 at <iso>"
    a seat or --exclude-family explain adds effort and families to every row
  rejection reasons reuse the frozen selector strings, e.g.
    "provider telemetry not fresh", "quota headroom N% is at or below R% reserve",
    "declared quota window <id> is absent from provider telemetry"
flags[${DESCRIPTOR_FLAGS.length + 1}]:
${DESCRIPTOR_FLAGS.map((flag) => `  ${flag.name}${flag.value ? ` <${flag.value}>` : ""}`).join(", ")}, --help
examples:
  llm-router-axi explain --kind review --difficulty hard --surface docs
  llm-router-axi explain --kind ship --difficulty medium --surface backend --usage-json usage.json
  llm-router-axi explain --seat critic --exclude-family claude
`;

export async function explainCommand(args: string[]): Promise<string> {
  const parsed = parseArgs("explain", args, DESCRIPTOR_FLAGS);
  const { booleans } = parsed;

  const descriptor = parseDescriptor("explain", parsed);
  const { target, project, excludeFamilies } = descriptor;
  const evaluation = await evaluateDescriptor({
    ...target,
    excludeFamilies,
    allowXhigh: descriptor.allowXhigh,
    allowAdvanced: descriptor.allowAdvanced,
    ...(project !== undefined ? { project } : {}),
    ...(descriptor.usageJson ? { usageJson: descriptor.usageJson } : {}),
    ...(descriptor.now !== undefined ? { now: descriptor.now } : {}),
  });
  const { result } = evaluation;

  const selected = result.decision
    ? {
        harness: result.decision.harness,
        model: result.decision.model ?? "harness-default",
        effort: result.decision.effort ?? null,
        provider: result.decision.provider,
        pool: result.decision.pool ?? null,
      }
    : null;

  const payload = {
    descriptor: {
      ...(target.seat !== undefined
        ? { seat: target.seat, ...(target.difficulty ? { difficulty: target.difficulty } : {}) }
        : { kind: target.kind, difficulty: target.difficulty }),
      now: evaluation.now,
      ...(project !== undefined ? { project } : {}),
      ...(excludeFamilies.length > 0 ? { excludedFamilies: excludeFamilies } : {}),
    },
    selected,
    reason: result.decision?.reason ?? result.report.reason ?? null,
    capacity: result.capacity,
    candidates: candidateRows(result),
  };

  if (booleans.has("--json")) {
    return JSON.stringify(payload, null, 2);
  }
  // A nested object renders as a bare `selected:` block header, which reads as
  // an empty value; join the axes into one inline line instead. With no
  // selection there is nothing to show, so the line is omitted entirely.
  const toonPayload: Record<string, unknown> = {
    descriptor: payload.descriptor,
    ...(selected
      ? { selected: `${selected.harness}/${selected.model}/${selected.provider}` }
      : {}),
    reason: payload.reason,
    capacity: payload.capacity,
    candidates: tabular(payload.candidates),
  };
  return toon(toonPayload, helpBlock([
    "Run `llm-router-axi route ... --flags` to dispatch the chosen candidate",
    "Rejection reasons are the frozen firstmate selector strings (docs/design.md §5)",
  ]));
}
