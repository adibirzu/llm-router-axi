import { AxiError } from "axi-sdk-js";

import { requireEnum, requireInteger, type FlagSpec, type ParsedArgs } from "../args.js";
import { FAMILY_ALIASES, FAMILY_VALUES, normalizeFamily, type Family } from "../families.js";
import type { LaneTarget } from "../router.js";
import { SEAT_VALUES } from "../seats.js";

export { SEAT_VALUES };

export const KIND_VALUES = [
  "ship",
  "scout",
  "review",
  "architecture",
  "admin",
] as const;

export const DIFFICULTY_VALUES = ["easy", "medium", "hard"] as const;

export const SURFACE_VALUES = [
  "backend",
  "frontend",
  "docs",
  "infra",
  "mixed",
] as const;

/** Flags shared by `route` and `explain` (the task descriptor). */
export const DESCRIPTOR_FLAGS: FlagSpec[] = [
  {
    name: "--kind",
    value: "ship|scout|review|architecture|admin",
    description: "Task kind",
  },
  {
    name: "--difficulty",
    value: "easy|medium|hard",
    description: "Task difficulty",
  },
  {
    name: "--surface",
    value: "backend|frontend|docs|infra|mixed",
    description: "Change surface",
  },
  {
    name: "--size",
    value: "changed-lines",
    description: "Expected changed lines (non-negative integer)",
  },
  {
    name: "--needs",
    value: "vision,long-context,tools",
    description: "Comma-separated capability needs",
  },
  { name: "--project", value: "name", description: "Project policy slug" },
  {
    name: "--seat",
    value: SEAT_VALUES.join("|"),
    description: "Route a seat lane from the policy `seats` block instead of a kind lane",
  },
  {
    name: "--exclude-family",
    value: "vendor[,vendor]",
    description: `Skip candidates in these vendor families (${FAMILY_VALUES.join("|")})`,
  },
  {
    name: "--allow-xhigh",
    description: "Lift the xhigh loop guard for this route (a benchmark run)",
  },
  {
    name: "--allow-advanced",
    description: "Explicitly authorize advancedOnly providers on allowed kinds/seats at non-default difficulties",
  },
  {
    name: "--usage-json",
    value: "path",
    description: "Read usage telemetry from this file instead of usage-axi",
  },
  {
    name: "--now",
    value: "epoch",
    description: "Fixed epoch second (test seam; defaults to now)",
  },
  { name: "--json", description: "Emit JSON instead of TOON" },
];

/** The decision fields every `route` output will carry once implemented. */
export const DECISION_FIELDS = [
  "harness",
  "model",
  "effort",
  "provider",
  "pool",
  "reason",
  "fallbacks[]",
  "capacity{ok,measured}",
] as const;

export const FM_SPAWN_FLAGS = "--harness X --model Y --effort Z" as const;

/** The parsed task descriptor `route` and `explain` share. */
export interface Descriptor {
  target: LaneTarget;
  excludeFamilies: Family[];
  allowXhigh: boolean;
  allowAdvanced: boolean;
  surface?: (typeof SURFACE_VALUES)[number];
  project?: string;
  usageJson?: string;
  now?: number;
}

/**
 * Validate the descriptor flags. A seat route needs only `--seat`; a kind
 * route needs both `--kind` and `--difficulty`. A project alone uses ship/medium.
 */
export function parseDescriptor(
  command: "route" | "explain",
  { values, booleans }: ParsedArgs,
): Descriptor {
  const kind = requireEnum(values.get("--kind"), "--kind", KIND_VALUES);
  const difficulty = requireEnum(
    values.get("--difficulty"),
    "--difficulty",
    DIFFICULTY_VALUES,
  );
  const surface = requireEnum(values.get("--surface"), "--surface", SURFACE_VALUES);
  const seat = requireEnum(values.get("--seat"), "--seat", SEAT_VALUES);
  const now = requireInteger(values.get("--now"), "--now");

  const project = values.get("--project");
  let target: LaneTarget;
  if (seat !== undefined) {
    target = { seat, ...(difficulty ? { difficulty } : {}), ...(kind ? { kind } : {}) };
  } else if (kind !== undefined && difficulty !== undefined) {
    target = { kind, difficulty };
  } else if (project && kind === undefined && difficulty === undefined) {
    target = { kind: "ship", difficulty: "medium" };
  } else {
    const missing = [
      kind === undefined ? "--kind" : undefined,
      difficulty === undefined ? "--difficulty" : undefined,
    ].filter((value): value is string => value !== undefined);
    throw new AxiError(
      `${command} is missing required flag${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`,
      "VALIDATION_ERROR",
      [
        `Usage: llm-router-axi ${command} --kind <kind> --difficulty <level>`,
        `Or route a seat: llm-router-axi ${command} --seat <${SEAT_VALUES.join("|")}>`,
      ],
    );
  }

  const usageJson = values.get("--usage-json");
  return {
    target,
    excludeFamilies: parseFamilies(values.get("--exclude-family")),
    allowXhigh: booleans.has("--allow-xhigh"),
    allowAdvanced: booleans.has("--allow-advanced"),
    ...(surface ? { surface } : {}),
    ...(project !== undefined ? { project } : {}),
    ...(usageJson ? { usageJson } : {}),
    ...(now !== undefined ? { now } : {}),
  };
}

/**
 * The descriptor flags that reproduce a route, for a help hint. The
 * exclusions are part of it: a critic or grader hint without them would
 * suggest a command that is refused.
 */
export function targetFlags(target: LaneTarget, excludeFamilies: Family[] = []): string {
  const lane = target.seat !== undefined
    ? `--seat ${target.seat}${target.difficulty ? ` --difficulty ${target.difficulty}` : ""}`
    : `--kind ${target.kind} --difficulty ${target.difficulty}`;
  return excludeFamilies.length > 0
    ? `${lane} --exclude-family ${excludeFamilies.join(",")}`
    : lane;
}

function parseFamilies(value: string | undefined): Family[] {
  const families: Family[] = [];
  for (const name of (value ?? "").split(",").map((item) => item.trim()).filter(Boolean)) {
    const family = normalizeFamily(name);
    if (!family) {
      throw new AxiError(`invalid value for --exclude-family: ${name}`, "VALIDATION_ERROR", [
        `--exclude-family takes vendor families: ${FAMILY_VALUES.join(" | ")}`,
        `aliases: ${FAMILY_VALUES.flatMap((item) => FAMILY_ALIASES[item].slice(1)).join(", ")}`,
      ]);
    }
    if (!families.includes(family)) families.push(family);
  }
  return families;
}
