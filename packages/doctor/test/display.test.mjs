import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DOCTOR_ENTRY_TYPE,
  deliverDoctorReport,
  registerDoctorRenderer,
  renderDoctorLines,
} from "../display.mjs";
import { collectReport, formatReport } from "../report.mjs";

const sampleReport = (overrides = {}) =>
  collectReport({
    piVersion: "1.5.0",
    nodeVersion: "v22.1.0",
    tools: () => [
      { name: "read", exposure: "direct" },
      { name: "doctor_report", exposure: "deferred" },
    ],
    activeTools: () => ["read", "tool_search"],
    router: () => ({ state: "ok", path: "/agent/router.json" }),
    agentFiles: () => [{ path: "/agent/agents/scout.md", ok: true }],
    ...overrides,
  });

test("renderDoctorLines preserves every line of a multi-line report and wraps to width", () => {
  const report = sampleReport({
    tools: () => [
      { name: "read", exposure: "direct" },
      { name: "read", exposure: "direct" },
    ],
    router: () => {
      throw new Error("EACCES");
    },
  });
  const text = formatReport(report);
  const lines = renderDoctorLines({ text, severity: "warning" }, { width: 40 });
  assert.ok(Array.isArray(lines));
  assert.ok(lines.length >= text.split("\n").length);
  for (const line of lines) assert.ok(line.length <= 40, `line too wide (${line.length}): ${line}`);

  const joined = lines.join("\n");
  assert.match(joined, /doctor: 1 problem, 1 unknown/);
  assert.match(joined, /pi 1\.5\.0/);
  assert.match(joined, /Problems:/);
  assert.match(joined, /duplicate tool name/);
  assert.match(joined, /Could not check:/);
  assert.match(joined, /EACCES/);
});

test("renderDoctorLines applies theme colors and handles empty or narrow inputs", () => {
  const colored = [];
  const theme = {
    fg(color, text) {
      colored.push({ color, text });
      return `<${color}>${text}</${color}>`;
    },
  };
  const lines = renderDoctorLines(
    { text: "doctor: no problems\n\npi 1.5.0 · node v22.1.0", severity: "info" },
    { width: 80, theme },
  );
  assert.equal(lines[0], "<accent>doctor: no problems</accent>");
  assert.equal(lines[1], "");
  assert.equal(lines[2], "pi 1.5.0 · node v22.1.0");
  assert.equal(renderDoctorLines(null), null);
  assert.equal(renderDoctorLines({ text: "   " }), null);
  assert.deepEqual(renderDoctorLines({ text: "doctor: no problems" }, { width: 0 }), []);
});

test("registerDoctorRenderer wires a non-context entry renderer and skips missing APIs", () => {
  assert.equal(registerDoctorRenderer({}), false);

  const renderers = new Map();
  const ok = registerDoctorRenderer({
    registerEntryRenderer(type, fn) {
      renderers.set(type, fn);
    },
  });
  assert.equal(ok, true);
  const renderer = renderers.get(DOCTOR_ENTRY_TYPE);
  assert.equal(typeof renderer, "function");
  assert.equal(
    renderer({ customType: DOCTOR_ENTRY_TYPE, data: {} }, { expanded: false }),
    undefined,
  );

  const component = renderer(
    {
      customType: DOCTOR_ENTRY_TYPE,
      data: { text: "doctor: no problems\n\npi 1.5.0 · node v22.1.0", severity: "info" },
    },
    { expanded: false },
  );
  assert.ok(component);
  assert.deepEqual(component.render(80), ["doctor: no problems", "", "pi 1.5.0 · node v22.1.0"]);
});

test("deliverDoctorReport uses non-context custom entry in TUI mode so toasts cannot truncate it", () => {
  const entries = [];
  const notified = [];
  const pi = {
    appendEntry(customType, data) {
      entries.push({ customType, data });
    },
  };
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      notify(text, level) {
        notified.push({ text, level });
      },
    },
  };
  const report = sampleReport();
  const outcome = deliverDoctorReport(pi, ctx, report, { hasRenderer: true });

  assert.equal(outcome.method, "entry");
  assert.equal(notified.length, 0);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].customType, DOCTOR_ENTRY_TYPE);
  assert.equal(entries[0].data.text, formatReport(report));
  assert.equal(entries[0].data.severity, "info");
});

test("deliverDoctorReport falls back cleanly to notify in non-TUI, non-UI, or throwing hosts", () => {
  const report = sampleReport({
    tools: () => [
      { name: "read", exposure: "direct" },
      { name: "read", exposure: "direct" },
    ],
  });

  // RPC mode (like smoke-pi.mjs) uses notify.
  const rpcNotes = [];
  const rpcOutcome = deliverDoctorReport(
    {
      appendEntry() {
        throw new Error("should not be called in rpc");
      },
    },
    { mode: "rpc", hasUI: true, ui: { notify: (text, level) => rpcNotes.push({ text, level }) } },
    report,
    { hasRenderer: true },
  );
  assert.equal(rpcOutcome.method, "notify");
  assert.equal(rpcNotes.length, 1);
  assert.equal(rpcNotes[0].level, "warning");
  assert.equal(rpcNotes[0].text, formatReport(report));

  // Throwing appendEntry in TUI mode falls back to notify.
  const fallbackNotes = [];
  const fallbackOutcome = deliverDoctorReport(
    {
      appendEntry() {
        throw new Error("read-only session");
      },
    },
    {
      mode: "tui",
      hasUI: true,
      ui: { notify: (text, level) => fallbackNotes.push({ text, level }) },
    },
    report,
    { hasRenderer: true },
  );
  assert.equal(fallbackOutcome.method, "notify");
  assert.equal(fallbackNotes.length, 1);
  assert.equal(fallbackNotes[0].text, formatReport(report));

  // Non-UI context without ctx.ui does not throw.
  const headless = deliverDoctorReport({}, { mode: "print", hasUI: false }, report, {
    hasRenderer: false,
  });
  assert.equal(headless.method, "notify");
});
