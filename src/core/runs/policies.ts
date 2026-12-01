import type { PhaseKind } from "../types";

export interface Policy { model: "opus" | "sonnet" | "haiku"; effort: "low" | "medium" | "high"; readOnly: boolean; handoff: { file: string | null; sections: string[] } }

// ARCH §7.5 fixed gates. A null file means the result itself (findings) is the handoff.
export const POLICIES: Record<PhaseKind, Policy> = {
  task: { model: "sonnet", effort: "medium", readOnly: false, handoff: { file: "task.md", sections: ["## Summary"] } },
  architecture: { model: "opus", effort: "high", readOnly: false, handoff: { file: "plan.md", sections: ["## Decisions", "## Components", "## Interfaces", "## Risks", "## Open questions"] } },
  code: { model: "sonnet", effort: "medium", readOnly: false, handoff: { file: "code.md", sections: ["## Changes", "## How to run"] } },
  tests: { model: "sonnet", effort: "medium", readOnly: false, handoff: { file: "tests.md", sections: ["## Coverage", "## Results"] } },
  bughunt: { model: "opus", effort: "high", readOnly: true, handoff: { file: null, sections: [] } },
  fix: { model: "sonnet", effort: "medium", readOnly: false, handoff: { file: "fix.md", sections: ["## Changes"] } },
  report: { model: "haiku", effort: "low", readOnly: false, handoff: { file: "report.md", sections: ["## Summary", "## What was built", "## Tests", "## Known issues"] } },
  research: { model: "sonnet", effort: "medium", readOnly: true, handoff: { file: null, sections: [] } },
  mechanical: { model: "haiku", effort: "low", readOnly: false, handoff: { file: "mechanical.md", sections: ["## Summary"] } },
};

// One installed slim agent per phase kind (assets/agents/lo-phase-<kind>.md).
export const PHASE_AGENT_KINDS = ["code", "tests", "bughunt", "fix", "report", "research", "mechanical", "architecture", "task"] as const;
export const phaseAgentName = (kind: string) => `lo-phase-${kind}`;
