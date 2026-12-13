import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { clearTaskState, getTaskState } from "../../../shared/task-state.mjs";

// plan-mode/index.ts imports getAgentDir from the pi host package, which is not
// installed in node_modules during unit tests. Provide a minimal stub module.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-coding-agent") {
      return {
        url: "data:text/javascript,export function getAgentDir(){return '/tmp/pi-agent';}",
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { default: planMode } = await import("../index.ts");

function createFakePi() {
  const commands = new Map();
  const tools = new Map();
  const handlers = new Map();
  const sentMessages = [];
  let activeTools = ["read", "bash", "edit", "write"];
  const flags = new Map();

  const pi = {
    registerCommand(name, def) {
      commands.set(name, def);
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
    registerFlag(name, def) {
      flags.set(name, def.default ?? false);
    },
    registerShortcut() {},
    getFlag(name) {
      return flags.get(name);
    },
    getAllTools() {
      return [...tools.values()];
    },
    getActiveTools() {
      return [...activeTools];
    },
    setActiveTools(next) {
      activeTools = [...next];
    },
    on(event, fn) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    async sendUserMessage(text, opts) {
      sentMessages.push({ text, opts });
    },
  };

  return {
    pi,
    commands,
    tools,
    sentMessages,
    setFlag(name, value) {
      flags.set(name, value);
    },
    async emit(event, payload, ctx) {
      for (const fn of handlers.get(event) ?? []) {
        await fn(payload, ctx);
      }
    },
  };
}

function createFakeCtx(cwd, { editor } = {}) {
  const notifications = [];
  return {
    cwd,
    hasUI: true,
    notifications,
    ui: {
      notify(title, level) {
        notifications.push({ title, level });
      },
      setStatus() {},
      setWidget() {},
      editor,
    },
  };
}

test("a recommendation cannot answer a decision, even with a confident model and a configured key", async (t) => {
  const { pi, tools } = createFakePi();
  planMode(pi);
  const params = {
    question: "Should I push the fix and open a PR?",
    options: ["Open a PR", "Keep it local"],
    recommended: "Open a PR",
  };
  const env = process.env;
  process.env = { ...env, TYPESAFE_API_KEY: "test-key" };
  t.after(() => {
    process.env = env;
  });
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      answers: { pick: { type: "choice", choice: params.recommended, confidence: 1 } },
    }),
  );
  const ask = async (ctx) => {
    const result = await tools
      .get("plan_mode_question")
      .execute("q", params, undefined, undefined, ctx);
    return result.content[0].text;
  };
  const select = t.mock.fn(async () => "Keep it local");
  assert.equal(await ask({ hasUI: true, ui: { select } }), "User answered: Keep it local");
  assert.equal(select.mock.callCount(), 1);
  assert.match(await ask({ hasUI: false }), /wait for the answer/);
  assert.match(await ask({ hasUI: true, ui: { select: async () => undefined } }), /cancelled/i);
  assert.match(
    await ask({
      hasUI: true,
      ui: {
        select: async () => {
          throw new Error("offline");
        },
      },
    }),
    /wait for the answer/,
  );
  assert.equal(fetch.mock.callCount(), 0);
});

const VALID_PLAN = [
  "# Ship shared task state",
  "",
  "1. Create `shared/task-state.mjs` with store and helpers.",
  "",
  "## Verification",
  "- Run `npm test` and `npm run check` and confirm every check passes.",
].join("\n");

const REVISED_PLAN = [
  "# Ship shared task state (v2)",
  "",
  "1. Update `shared/task-state.mjs` and wire `plan-mode` + `safe-compact`.",
  "",
  "## Verification",
  "- Run `npm test` and `npm run check` and confirm every check passes.",
].join("\n");

const DELEGATED_BLOCK = [
  "<!-- delegated-task:start -->",
  "## Delegated task handoff",
  "- Objective: preserve handoff across plan revisions",
  "- First action on resume: run npm test",
  "<!-- delegated-task:end -->",
].join("\n");

test("plan-mode publishes task state across lifecycle, preserves /handoff block, and keeps lastApprovedPlanPath", async (t) => {
  clearTaskState();
  const dir = await mkdtemp(path.join(tmpdir(), "plan-mode-task-state-"));
  t.after(async () => {
    clearTaskState();
    await rm(dir, { recursive: true, force: true });
  });

  const harness = createFakePi();
  planMode(harness.pi);
  const planCmd = harness.commands.get("plan");
  const completeTool = harness.tools.get("plan_mode_complete");

  let editorPrefill = null;
  const ctx = createFakeCtx(dir, {
    editor: async (_title, prefill) => {
      editorPrefill = prefill;
      return `${prefill}\n\n## Implementation note\n- Edited after approval.\n`;
    },
  });

  // session_start publishes clean initial state
  await harness.emit("session_start", {}, ctx);
  assert.deepEqual(getTaskState(), {
    planPath: null,
    planApproved: false,
    planMode: false,
    objective: null,
  });

  // /plan start publishes planMode: true
  await planCmd.handler("start", ctx);
  assert.deepEqual(getTaskState(), {
    planPath: null,
    planApproved: false,
    planMode: true,
    objective: null,
  });

  // plan_mode_complete writes .pi/PLAN.md and publishes planPath
  const expectedPath = path.join(dir, ".pi", "PLAN.md");
  await completeTool.execute("c1", { plan: VALID_PLAN }, undefined, undefined, ctx);
  assert.deepEqual(getTaskState(), {
    planPath: expectedPath,
    planApproved: false,
    planMode: true,
    objective: null,
  });

  // /handoff splices a delegated-task block into .pi/PLAN.md; a subsequent
  // plan_mode_complete updates .pi/PLAN.md in place (no .2) and preserves it.
  const currentDisk = await readFile(expectedPath, "utf8");
  await writeFile(expectedPath, `${currentDisk}\n\n${DELEGATED_BLOCK}\n`, "utf8");
  await completeTool.execute("c2", { plan: REVISED_PLAN }, undefined, undefined, ctx);

  const files = await readdir(path.join(dir, ".pi"));
  assert.deepEqual(files, ["PLAN.md"]);
  const updatedDisk = await readFile(expectedPath, "utf8");
  assert.match(updatedDisk, /Ship shared task state \(v2\)/);
  assert.ok(updatedDisk.includes(DELEGATED_BLOCK));

  // /plan approve retains lastApprovedPlanPath and publishes planApproved: true
  await planCmd.handler("approve", ctx);
  assert.deepEqual(getTaskState(), {
    planPath: expectedPath,
    planApproved: true,
    planMode: false,
    objective: null,
  });

  // /plan status still shows the approved plan path during implementation
  ctx.notifications.length = 0;
  await planCmd.handler("status", ctx);
  assert.ok(
    ctx.notifications.some((n) => n.title.includes(expectedPath) && /approved/i.test(n.title)),
  );

  // /plan edit still works on the approved plan file during implementation
  await planCmd.handler("edit", ctx);
  assert.ok(editorPrefill && editorPrefill.includes("Ship shared task state (v2)"));
  const editedDisk = await readFile(expectedPath, "utf8");
  assert.match(editedDisk, /Edited after approval\./);

  // Re-entering and exiting plan mode updates planMode back to false
  await planCmd.handler("start", ctx);
  assert.equal(getTaskState().planMode, true);
  await planCmd.handler("exit", ctx);
  assert.equal(getTaskState().planMode, false);
});
