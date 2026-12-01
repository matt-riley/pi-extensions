import assert from "node:assert/strict";
import { test } from "node:test";
import { tui } from "../../footer/test/tui-fixture.mjs";
import {
  installToasts,
  overlayVisible,
  readToastSettings,
  restoreNotify,
  timeoutMs,
  wrapNotify,
} from "../extension.mjs";
import { createToastHistory } from "../toast.mjs";

test("readToastSettings defaults and env overrides", () => {
  const s = readToastSettings({});
  assert.equal(s.capture, true);
  assert.equal(s.width, 44);
  assert.equal(s.maxVisible, 3);
  assert.equal(s.maxChars, 140);
  assert.equal(s.historyLimit, 20);
  assert.equal(s.timeout.info, 4000);
  assert.equal(s.timeout.warning, 6000);
  assert.equal(s.timeout.error, 8000);

  const off = readToastSettings({
    PI_TOAST_CAPTURE: "0",
    PI_TOAST_WIDTH: "32",
    PI_TOAST_MAX_VISIBLE: "2",
    PI_TOAST_MAX_CHARS: "100",
    PI_TOAST_HISTORY: "5",
  });
  assert.equal(off.capture, false);
  assert.equal(off.width, 32);
  assert.equal(off.maxVisible, 2);
  assert.equal(off.maxChars, 100);
  assert.equal(off.historyLimit, 5);
});

test("timeoutMs picks severity defaults", () => {
  const settings = readToastSettings({});
  assert.equal(timeoutMs("info", settings), 4000);
  assert.equal(timeoutMs("warning", settings), 6000);
  assert.equal(timeoutMs("error", settings), 8000);
  assert.equal(timeoutMs(undefined, settings), 4000);
});

test("overlayVisible hides narrow or short terminals", () => {
  assert.equal(overlayVisible(29, 20), false);
  assert.equal(overlayVisible(30, 7), false);
  assert.equal(overlayVisible(30, 8), true);
});

test("wrapNotify forwards to queue with severity timeouts", () => {
  const shown = [];
  const queue = { show: (text, severity, ms) => shown.push({ text, severity, ms }) };
  const settings = readToastSettings({});
  const notify = wrapNotify(queue, settings);
  notify("hello", "warning");
  assert.deepEqual(shown, [{ text: "hello", severity: "warning", ms: 6000 }]);
});

test("restoreNotify only swaps when our wrapper is still installed", () => {
  const original = () => {};
  const installed = () => {};
  const other = () => {};
  const ui = { notify: installed };
  restoreNotify(ui, original, installed);
  assert.equal(ui.notify, original);
  ui.notify = other;
  restoreNotify(ui, original, installed);
  assert.equal(ui.notify, other);
});

test("wrapNotify passes multi-line and over-budget notices to original notify while recording history", () => {
  const shown = [];
  const passed = [];
  const queue = { show: (text, severity, ms) => shown.push({ text, severity, ms }) };
  const original = (text, level) => passed.push({ text, level });
  const history = createToastHistory(20);
  const settings = readToastSettings({});
  const notify = wrapNotify(queue, settings, { original, history, piTui: tui });

  notify("short ok", "info");
  notify("doctor: no problems\n\npi 1.5.0 · node v22.1.0", "info");
  notify("x".repeat(150), "error");

  assert.equal(shown.length, 1);
  assert.equal(shown[0].text, "short ok");
  assert.equal(passed.length, 2);
  assert.match(passed[0].text, /^doctor: no problems\n\npi 1\.5\.0/);
  assert.equal(passed[1].text.length, 150);
  assert.equal(passed[1].level, "error");
  assert.equal(history.size, 3);
  assert.deepEqual(
    history.list().map((e) => e.delivered),
    ["toast", "passthrough", "passthrough"],
  );
});

function createFakeHost() {
  const events = new Map();
  const commands = new Map();
  const directNotes = [];
  let overlayShown = 0;
  let overlayHidden = 0;
  let activeOverlay = false;

  const fakeTui = {
    showOverlay() {
      overlayShown++;
      activeOverlay = true;
      return {
        hide() {
          overlayHidden++;
          activeOverlay = false;
        },
      };
    },
    requestRender() {},
  };

  const pi = {
    on(event, fn) {
      events.set(event, fn);
    },
    registerCommand(name, def) {
      commands.set(name, def);
    },
  };

  const ctx = {
    mode: "tui",
    ui: {
      theme: { fg: (_token, text) => text },
      setWidget(_key, factory) {
        if (typeof factory === "function") factory(fakeTui);
      },
      notify(text, level) {
        directNotes.push({ text, level });
      },
    },
  };

  return {
    pi,
    ctx,
    events,
    commands,
    directNotes,
    get overlayShown() {
      return overlayShown;
    },
    get overlayHidden() {
      return overlayHidden;
    },
    get activeOverlay() {
      return activeOverlay;
    },
  };
}

test("/toasts shows history, dismisses active overlay without re-opening it, and clears history", async () => {
  const host = createFakeHost();
  installToasts(host.pi, tui);
  host.events.get("session_start")({}, host.ctx);
  const cmd = host.commands.get("toasts");
  assert.ok(cmd, "/toasts command should be registered");

  // Short notification opens the toast overlay; multi-line passes straight through.
  host.ctx.ui.notify("Saved config", "info");
  assert.equal(host.activeOverlay, true);
  assert.equal(host.directNotes.length, 0);

  host.ctx.ui.notify("line 1\nline 2", "warning");
  assert.equal(host.directNotes.length, 1);
  assert.equal(host.directNotes[0].text, "line 1\nline 2");

  // `/toasts` prints history directly without adding itself to history.
  await cmd.handler("", host.ctx);
  assert.equal(host.directNotes.length, 2);
  assert.match(host.directNotes[1].text, /Recent notifications \(2\):/);
  assert.match(host.directNotes[1].text, /1\. \[info\] Saved config/);
  assert.match(host.directNotes[1].text, /2\. \[warning\] line 1\n {3}line 2/);

  // `/toasts dismiss` hides active overlay so /settings is unblocked, and does NOT open a new toast.
  await cmd.handler("dismiss", host.ctx);
  assert.equal(host.activeOverlay, false);
  assert.equal(host.overlayHidden, 1);
  assert.match(host.directNotes[2].text, /Dismissed 1 active toast\./);

  // History is still intact after dismiss.
  await cmd.handler("", host.ctx);
  assert.match(host.directNotes[3].text, /Recent notifications \(2\):/);

  // `/toasts clear` dismisses any active toast AND clears history.
  host.ctx.ui.notify("Another toast", "info");
  assert.equal(host.activeOverlay, true);
  await cmd.handler("clear", host.ctx);
  assert.equal(host.activeOverlay, false);
  assert.match(host.directNotes[4].text, /cleared 3 notifications, dismissed 1 active toast/);

  await cmd.handler("", host.ctx);
  assert.equal(host.directNotes[5].text, "No recent notifications.");

  // Unknown subcommand reports usage directly.
  await cmd.handler("bogus", host.ctx);
  assert.equal(host.directNotes[6].level, "warning");
  assert.match(host.directNotes[6].text, /Usage: \/toasts/);

  host.events.get("session_shutdown")({}, host.ctx);
});

test("/toasts works cleanly in non-TUI mode", async () => {
  const host = createFakeHost();
  host.ctx.mode = "rpc";
  installToasts(host.pi, tui);
  host.events.get("session_start")({}, host.ctx);
  const cmd = host.commands.get("toasts");
  await cmd.handler("", host.ctx);
  assert.equal(host.directNotes.length, 1);
  assert.equal(host.directNotes[0].text, "No recent notifications.");
  await cmd.handler("dismiss", host.ctx);
  assert.equal(host.directNotes[1].text, "No active toasts to dismiss.");
});
