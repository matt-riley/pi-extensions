import { test } from "node:test";
import assert from "node:assert/strict";
import {
  clearTaskState,
  extractDelegatedSection,
  formatTaskStateHint,
  getTaskState,
  mergePlanWithDelegated,
  setTaskState,
} from "../task-state.mjs";

const DELEGATED_BLOCK = [
  "<!-- delegated-task:start -->",
  "## Delegated task handoff",
  "- Objective: ship task-state",
  "- First action on resume: run npm run check",
  "<!-- delegated-task:end -->",
].join("\n");

test("task state store defaults, patches, isolates snapshots, and clears", () => {
  clearTaskState();
  assert.deepEqual(getTaskState(), {
    planPath: null,
    planApproved: false,
    planMode: false,
    objective: null,
  });

  const updated = setTaskState({
    planPath: "  /repo/.pi/PLAN.md  ",
    planMode: true,
    objective: "Add shared task state",
    ignored: "nope",
  });
  assert.deepEqual(updated, {
    planPath: "/repo/.pi/PLAN.md",
    planApproved: false,
    planMode: true,
    objective: "Add shared task state",
  });

  // Mutating the returned snapshot does not mutate internal state.
  updated.planPath = "/mutated";
  assert.equal(getTaskState().planPath, "/repo/.pi/PLAN.md");

  setTaskState({ planApproved: true, planMode: false });
  assert.deepEqual(getTaskState(), {
    planPath: "/repo/.pi/PLAN.md",
    planApproved: true,
    planMode: false,
    objective: "Add shared task state",
  });

  // Partial clear resets only named keys.
  clearTaskState(["objective", "planApproved"]);
  assert.deepEqual(getTaskState(), {
    planPath: "/repo/.pi/PLAN.md",
    planApproved: false,
    planMode: false,
    objective: null,
  });

  // Full clear resets everything.
  clearTaskState();
  assert.deepEqual(getTaskState(), {
    planPath: null,
    planApproved: false,
    planMode: false,
    objective: null,
  });
});

test("extractDelegatedSection extracts a single valid block and rejects ambiguous input", () => {
  assert.equal(extractDelegatedSection(null), null);
  assert.equal(extractDelegatedSection("# Plan\n\nNo handoff here."), null);

  const doc = `# Plan\n\n1. Step one\n\n${DELEGATED_BLOCK}\n`;
  assert.equal(extractDelegatedSection(doc), DELEGATED_BLOCK);

  // Missing end marker -> null
  assert.equal(extractDelegatedSection("<!-- delegated-task:start -->\nunclosed"), null);
  // Inverted markers -> null
  assert.equal(
    extractDelegatedSection("<!-- delegated-task:end -->\n<!-- delegated-task:start -->"),
    null,
  );
  // Duplicate start or end markers -> null
  assert.equal(extractDelegatedSection(`${DELEGATED_BLOCK}\n${DELEGATED_BLOCK}`), null);
  assert.equal(extractDelegatedSection(`${DELEGATED_BLOCK}\n<!-- delegated-task:end -->`), null);
});

test("mergePlanWithDelegated preserves existing delegated block without duplicating it", () => {
  const existing = `# Old Plan\n\n1. Old step\n\n${DELEGATED_BLOCK}\n`;
  const merged = mergePlanWithDelegated("# New Plan\n\n1. New step", existing);
  assert.equal(merged, `# New Plan\n\n1. New step\n\n${DELEGATED_BLOCK}\n`);

  // No delegated block in existing -> returns newPlan unchanged
  assert.equal(mergePlanWithDelegated("# New Plan", "# Old Plan"), "# New Plan");
  assert.equal(mergePlanWithDelegated("# New Plan", null), "# New Plan");

  // newPlan already has its own delegated block -> does not duplicate
  const alreadyHas = `# New Plan\n\n${DELEGATED_BLOCK}`;
  assert.equal(mergePlanWithDelegated(alreadyHas, existing), alreadyHas);
});

test("formatTaskStateHint returns null when empty and 1-3 concise lines when active", () => {
  assert.equal(formatTaskStateHint(null), null);
  assert.equal(
    formatTaskStateHint({ planPath: null, planApproved: false, planMode: false, objective: null }),
    null,
  );

  const planning = formatTaskStateHint({
    planPath: "/repo/.pi/PLAN.md",
    planApproved: false,
    planMode: true,
    objective: null,
  });
  assert.match(planning, /Plan mode: active/);
  assert.match(planning, /\/repo\/\.pi\/PLAN\.md/);
  assert.match(planning, /unapproved/);
  assert.ok(planning.split("\n").length <= 3);

  const implementing = formatTaskStateHint({
    planPath: "/repo/.pi/PLAN.md",
    planApproved: true,
    planMode: false,
    objective: "Preserve plan state\nacross compaction",
  });
  assert.match(implementing, /\/repo\/\.pi\/PLAN\.md/);
  assert.match(implementing, /approved/);
  assert.match(implementing, /Objective: Preserve plan state across compaction/);
  assert.ok(implementing.split("\n").length <= 3);
});
