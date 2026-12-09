import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { saveResponse } from "../response.mjs";
import { installReviewView, reviewRows, reviewPage } from "../view.mjs";

test("report groups matched evidence by file and escapes finding text", () => {
  const rows = reviewRows(
    { kept: [{ index: 0, text: "<script>", quote: { quotes: ["load(key)"] } }], dropped: [] },
    "diff --git a/cache.ts b/cache.ts\n+++ b/cache.ts\n+load(key)",
  );
  assert.equal(rows[0].file, "cache.ts");
  const html = reviewPage(rows, false);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /<pre>load\(key\)<\/pre>/);
});

async function openView(mode, branch = [], commandName = "view", exec, rexBlock = "") {
  let handle, serve, url;
  let draft = "Existing note";
  const sent = [];
  const launches = [];
  const pi = {
    sendUserMessage(text, options) {
      sent.push({ text, options });
    },
    on() {},
    registerCommand(name, command) {
      if (name === commandName) handle = command.handler;
    },
    exec(bin, args) {
      if (bin !== "terminal-browser" || args[0] !== "open") return exec(bin, args, url);
      launches.push(args.slice());
      const result = exec
        ? exec(bin, args)
        : (assert.deepEqual(args.slice(2), ["--split", "right", "--no-merge"]), { code: 0 });
      if ((result.code ?? 0) === 0) url = new URL(args[1]);
      return result;
    },
  };
  installReviewView(
    pi,
    (callback) => {
      serve = callback;
      return {
        once() {},
        listen(_port, host, ready) {
          assert.equal(host, "127.0.0.1");
          ready();
        },
        address: () => ({ port: 4000 }),
        close() {},
        closeAllConnections() {},
      };
    },
    rexBlock,
  );
  await handle(mode, {
    sessionManager: { getBranch: () => branch },
    hasUI: true,
    ui: {
      notify() {},
      getEditorText: () => draft,
      setEditorText: (text) => {
        draft = text;
      },
    },
  });
  async function request(method, origin, body, suffix = "") {
    const req = Object.assign(Readable.from([body]), {
      url: url.pathname + suffix,
      method,
      headers: { host: url.host, origin },
    });
    const res = {
      code: 200,
      setHeader() {},
      writeHead(code) {
        this.code = code;
        return this;
      },
      end(content) {
        this.body = content;
      },
    };
    await serve(req, res);
    return res;
  }
  return {
    draft: () => draft,
    sent,
    launches,
    get: (suffix) => request("GET", url.origin, "", suffix),
    submit: async (body, origin = url.origin) => (await request("POST", origin, body)).code,
    reopen: (args = mode) =>
      handle(args, {
        sessionManager: { getBranch: () => branch },
        hasUI: true,
        ui: { notify() {}, getEditorText: () => draft, setEditorText: (text) => (draft = text) },
      }),
  };
}

test("two selections return to the editor once, preserving the current draft", async () => {
  const view = await openView("demo");
  const submit = (origin) => view.submit("id=2&id=1", origin);
  assert.equal(await submit("http://other.example"), 403);
  assert.equal(await submit(), 200);
  assert.match(view.draft(), /^Existing note\n\nDiscuss these sample findings:/);
  assert.match(view.draft(), /#1 \[src\/cache.ts\].*\n- #2 \[src\/cache.ts\]/);
  assert.equal(await submit(), 409);
});

for (const shared of [false, true]) {
  test(
    shared
      ? "a viewer with another tab is left open"
      : "a successful draft closes only its Rex split; an invalid submission leaves it open",
    async () => {
      let listings = 0;
      const closed = [];
      const self = { tab: "window:pi", pane: "block:editor" };
      const view = await openView(
        "response",
        [
          {
            id: "reply",
            type: "custom",
            customType: "interactive-response",
            data: { title: "Benchmark", blocks: [], followups: ["Rerun the benchmark."] },
          },
        ],
        "view",
        (bin, args, url) => {
          if (bin === "rex") {
            assert.deepEqual(args.slice(0, 2), ["block", "close"]);
            closed.push(args[2]);
          }
          if (args[0] !== "ls") return { code: 0 };
          assert.deepEqual(args, ["ls", "--json"]);
          const tabs = [{ url: url.href }];
          if (shared && ++listings === 2) tabs.push({ url: "https://example.org" });
          return {
            code: 0,
            stdout: JSON.stringify({
              self,
              browsers: [
                { key: "viewer", pane: { ...self, pane: "block:viewer" }, splitDir: "right", tabs },
                {
                  key: "other",
                  pane: { ...self, pane: "block:other" },
                  splitDir: "right",
                  tabs: [{ url: "https://example.com" }],
                },
              ],
            }),
          };
        },
        self.pane,
      );
      assert.equal(await view.submit("id=2"), 400);
      assert.deepEqual(closed, []);
      assert.equal(await view.submit("id=1"), 200);
      assert.match(view.draft(), /^Existing note\n\nRegarding “Benchmark”: Rerun the benchmark\.$/);
      assert.deepEqual(view.sent, []);
      assert.deepEqual(closed, shared ? [] : ["block:viewer"]);
    },
  );
}

for (const layout of ["table", "cards"]) {
  test(`design comparison renders ${layout} and drafts the chosen option`, async () => {
    const data = {
      question: "How to deliver events?",
      layout,
      options: [
        { name: "Polling", benefit: "Easy to deploy", cost: "Idle requests" },
        { name: "SSE", benefit: "Low latency", cost: "Long connections" },
      ],
    };
    const branch = [{ id: "a", type: "custom", customType: "design-comparison", data }];
    const view = await openView("compare", branch);
    const { body } = await view.get();
    assert.match(body, layout === "table" ? /Table\(/ : /Card\(/);
    assert.match(body, /openui-bundle.min.js/);
    assert.equal(await view.submit("id=1&id=2"), 400);
    assert.equal(await view.submit("id=2"), 200);
    assert.match(view.draft(), /Existing note\n\nPlan the first implementation slice for “SSE”/);
    assert.doesNotMatch(view.draft(), /Polling/);
    const stale = await openView("compare", branch);
    branch.push({ ...branch[0], id: "new" });
    assert.equal(await stale.submit("id=1"), 409);
  });
}

test("latest and explicit commands route independently on a mixed branch", async () => {
  const review = {
    type: "custom",
    id: "r",
    customType: "review-view",
    data: { rows: [{ id: 1, file: "jobs.ts", text: "Old review", evidence: [] }] },
  };
  const design = {
    type: "custom",
    id: "d",
    customType: "design-comparison",
    data: {
      question: "Polling or SSE?",
      layout: "table",
      options: [{ name: "SSE", benefit: "Push", cost: "Connection" }],
    },
  };
  const branch = [review, design];
  const latest = await openView("", branch);
  assert.match((await latest.get()).body, /<title>Polling or SSE[?]<\/title>/);
  branch.push({ ...review, id: "new" });
  for (const [mode, command, title] of [
    ["", "view", "Review findings"],
    ["compare", "view", "Polling or SSE?"],
    ["", "view-design", "Polling or SSE?"],
    ["review", "view", "Review findings"],
  ]) {
    const pane = await openView(mode, branch, command);
    assert.ok((await pane.get()).body.includes("<title>" + title + "</title>"));
  }
});

test("a composed response survives resume, renders offline, and drafts a chosen follow-up", async () => {
  const entries = [];
  const pi = {
    appendEntry(customType, data) {
      entries.push({ id: "answer", type: "custom", customType, data });
    },
  };
  const data = {
    title: "Recover a task",
    blocks: [
      { kind: "text", heading: "Ownership", items: ["One worker owns the lease."] },
      { kind: "steps", heading: "Recovery", items: ["Read the checkpoint.", "Acquire the lease."] },
      {
        kind: "table",
        heading: "States",
        columns: ["State", "Action"],
        rows: [["<ready>", "Resume"]],
      },
    ],
    followups: ["Show the restart test."],
  };
  const result = saveResponse(pi, data);
  assert.match(result.content[0].text, /Read the checkpoint/);
  const view = await openView("", JSON.parse(JSON.stringify(entries)));
  const html = (await view.get()).body;
  assert.match(html, /<td>&lt;ready&gt;<\/td>/);
  assert.match(html, /<p>2\. Acquire the lease\.<\/p>/);
  assert.match(html, /Draft follow-up in Pi/);
  assert.equal(await view.submit("id=1"), 200);
  assert.match(
    view.draft(),
    /Existing note\n\nRegarding “Recover a task”: Show the restart test\./,
  );
  const readOnly = await openView("response", [
    { ...entries[0], data: { ...data, followups: [] } },
  ]);
  assert.doesNotMatch((await readOnly.get()).body, /<button>/);
  const malformed = saveResponse(pi, {
    ...data,
    blocks: [{ ...data.blocks[2], rows: [["short"]] }],
  });
  assert.equal(malformed.isError, true);
  assert.equal(entries.length, 1);
});

test("five prototypes keep their exact previews across resume and send one choice with its note", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-prototype-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entries = [];
  const prototypes = Array.from({ length: 5 }, (_, i) => ({
    file: `site-${i + 1}.html`,
    name: `Design ${i + 1}`,
  }));
  for (const p of prototypes)
    writeFileSync(
      join(root, p.file),
      `<button onclick="this.textContent='Added'">${p.name}</button>`,
    );
  const pi = {
    appendEntry(customType, data) {
      entries.push({ id: "gallery", type: "custom", customType, data });
    },
  };
  const data = { title: "Shop", blocks: [], prototypes };
  assert.equal(saveResponse(pi, data, root).isError, undefined);
  writeFileSync(join(root, "site-3.html"), "later edit");
  const view = await openView("response", JSON.parse(JSON.stringify(entries)));
  const html = (await view.get()).body;
  assert.equal((html.match(/<iframe /g) ?? []).length, 5);
  assert.match(html, /sandbox="allow-scripts"/);
  assert.match((await view.get("/prototype/3")).body, /onclick=.*Design 3/);
  assert.equal((await view.get("/prototype/6")).code, 404);
  assert.equal(await view.submit("id=1&id=2"), 400);
  assert.equal(await view.submit("id=3&note=Use+the+header+from+1"), 200);
  assert.equal(await view.submit("id=2"), 409);
  assert.equal(view.sent.length, 1);
  assert.equal(view.sent[0].options.deliverAs, "followUp");
  assert.match(view.sent[0].text, /prototype 3.*Design 3/s);
  assert.match(view.sent[0].text, /site-3\.html \(SHA-256 [a-f0-9]{64}/);
  assert.match(view.sent[0].text, /Use the header from 1/);
  assert.equal(view.draft(), "Existing note");
  assert.equal(
    saveResponse(pi, { ...data, prototypes: [{ file: "missing.html", name: "Missing" }] }, root)
      .isError,
    true,
  );
  assert.equal(entries.length, 1);
});

test("research charts preserve units and source alongside directed architecture diagrams", async () => {
  const data = {
    title: "Research",
    blocks: [
      {
        kind: "diagram",
        heading: "Dispatch",
        edges: [{ from: "Queue", to: "Worker", label: "delivers task" }],
      },
      {
        kind: "chart",
        heading: "Latency",
        unit: "ms",
        source: "Benchmark A",
        points: [
          { label: "Warm", value: 8 },
          { label: "Cold", value: 23 },
        ],
      },
    ],
  };
  const view = await openView("response", [
    { id: "research", type: "custom", customType: "interactive-response", data },
  ]);
  const html = (await view.get()).body;
  assert.ok(html.indexOf("<svg") < html.indexOf("BarChart("));
  assert.match(html, /Queue → Worker · delivers task/);
  assert.match(html, /Warm: 8 ms/);
  assert.match(html, /Benchmark A/);
});

const UNKNOWN_NO_MERGE =
  "terminal-browser: unknown option --no-merge (terminal-browser open --help)\n";

test("opens a split with --no-merge on a current terminal-browser release", async () => {
  const view = await openView("demo");
  assert.equal(view.launches.length, 1);
  assert.deepEqual(view.launches[0].slice(2), ["--split", "right", "--no-merge"]);
  assert.match((await view.get()).body, /<title>Sample review<\/title>/);
});

test("retries without --no-merge when a newer terminal-browser rejects the flag", async () => {
  const view = await openView("demo", [], "view", (_bin, args) => {
    if (args.includes("--no-merge")) return { code: 1, stderr: UNKNOWN_NO_MERGE };
    return { code: 0 };
  });
  assert.equal(view.launches.length, 2);
  assert.deepEqual(view.launches[0].slice(2), ["--split", "right", "--no-merge"]);
  assert.deepEqual(view.launches[1].slice(2), ["--split", "right"]);
  assert.equal(view.launches[0][1], view.launches[1][1]);
  assert.match((await view.get()).body, /<title>Sample review<\/title>/);
});

test("the viewer page uses the full pane width and lays prototypes out in a responsive grid", async () => {
  const view = await openView("demo");
  const html = (await view.get()).body;
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
  assert.doesNotMatch(style, /max-width:\s*48rem/);
  assert.match(style, /form\s*\{[^}]*display:\s*grid/);
  assert.match(
    style,
    /grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(min\(100%,\s*\d+rem\),\s*1fr\)\)/,
  );
  assert.match(style, /form\s*>\s*:not\(\.prototype\)\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);
});

async function failingOpen(exec, port = 4100) {
  let handle,
    serve,
    closed = 0;
  const notices = [];
  const launches = [];
  const pi = {
    on() {},
    registerCommand(name, command) {
      if (name === "view") handle = command.handler;
    },
    async exec(bin, args) {
      assert.equal(bin, "terminal-browser");
      launches.push(args.slice());
      return exec(bin, args);
    },
  };
  installReviewView(pi, (callback) => {
    serve = callback;
    return {
      once() {},
      listen(_port, _host, ready) {
        ready();
      },
      address: () => ({ port }),
      close() {
        closed += 1;
      },
      closeAllConnections() {},
    };
  });
  await handle("demo", {
    sessionManager: { getBranch: () => [] },
    hasUI: true,
    ui: { notify: (message, level) => notices.push({ message, level }) },
  });
  async function get(path) {
    const res = {
      code: 200,
      setHeader() {},
      writeHead(code) {
        this.code = code;
        return this;
      },
      end(content) {
        this.body = content;
      },
    };
    await serve({ url: path, method: "GET", headers: { host: "127.0.0.1:4100" } }, res);
    return res;
  }
  return { notices, launches, closed: () => closed, get };
}

const ESC = String.fromCharCode(27);
const OSC8_LINK = new RegExp(
  `${ESC}\\]8;;(http://127\\.0\\.0\\.1:4100/[0-9a-f-]{36})${ESC}\\\\(http://127\\.0\\.0\\.1:4100/[0-9a-f-]{36})${ESC}\\]8;;${ESC}\\\\`,
);

for (const [label, exec, reason] of [
  [
    "terminal-browser is missing",
    async () => {
      throw Object.assign(new Error("spawn terminal-browser ENOENT"), { code: "ENOENT" });
    },
    "spawn terminal-browser ENOENT",
  ],
  [
    "the open fails",
    async () => ({ code: 1, stderr: "terminal-browser: no pane\n" }),
    "terminal-browser: no pane",
  ],
]) {
  test(`when ${label}, the warning stays and adds a clickable link that still serves the page`, async () => {
    const run = await failingOpen(exec);
    assert.equal(run.launches.length, 1, "other failures must not retry");
    assert.deepEqual(run.launches[0].slice(2), ["--split", "right", "--no-merge"]);
    assert.equal(run.notices.length, 1);
    const { message, level } = run.notices[0];
    assert.equal(level, "warning");
    assert.match(
      message,
      new RegExp("Review pane: " + reason.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
    const link = OSC8_LINK.exec(message);
    assert.ok(link, "warning contains an OSC 8 hyperlink");
    assert.equal(link[1], link[2], "visible link text is the plain URL");
    assert.equal(run.closed(), 0, "the loopback server stays up for the link");
    const page = await run.get(new URL(link[1]).pathname);
    assert.equal(page.code, 200);
    assert.match(page.body, /<title>Sample review<\/title>/);
  });
}

test("when both open attempts fail, the retry happens once and the warning adds the clickable link", async () => {
  const run = await failingOpen(async (_bin, args) => {
    if (args.includes("--no-merge")) return { code: 1, stderr: UNKNOWN_NO_MERGE };
    return { code: 1, stderr: "terminal-browser: no pane\n" };
  });
  assert.equal(run.launches.length, 2, "exactly one retry");
  assert.deepEqual(run.launches[0].slice(2), ["--split", "right", "--no-merge"]);
  assert.deepEqual(run.launches[1].slice(2), ["--split", "right"]);
  assert.equal(run.notices.length, 1);
  assert.equal(run.notices[0].level, "warning");
  assert.match(run.notices[0].message, /Review pane: terminal-browser: no pane/);
  assert.ok(OSC8_LINK.exec(run.notices[0].message), "warning contains an OSC 8 hyperlink");
  assert.equal(run.closed(), 0, "the loopback server stays up for the link");
});

test("the OSC 8 link drops control characters so a URL cannot break out of the escape sequence", async () => {
  const BEL = String.fromCharCode(7);
  const C1_ST = String.fromCharCode(0x9c);
  const run = await failingOpen(
    async () => ({ code: 1, stderr: "terminal-browser: no pane\n" }),
    `4100${ESC}${BEL}${C1_ST}`,
  );
  assert.equal(run.notices.length, 1);
  const { message } = run.notices[0];
  const link = /\nOpen ([\s\S]*)$/.exec(message)?.[1] ?? "";
  assert.ok(link.startsWith(`${ESC}]8;;`), "link is an OSC 8 hyperlink");
  const inner = link.slice(`${ESC}]8;;`.length);
  const [url] = inner.split(`${ESC}\\`);
  // oxlint-disable-next-line no-control-regex -- the test checks that control characters are gone.
  assert.doesNotMatch(url, /[\u0000-\u001f\u007f-\u009f]/, "no control characters inside the URL");
  assert.equal(inner.split(`${ESC}\\`).length, 3, "only the two OSC 8 terminators use ESC");
  assert.match(url, /^http:\/\/127\.0\.0\.1:4100\/[0-9a-f-]{36}$/);
});

function rexExec({ listings = [], closeResult = { code: 0 }, log = [] } = {}) {
  const self = { tab: "window:pi", pane: "block:editor" };
  let n = 0;
  const exec = (bin, args, url) => {
    log.push([bin, ...args]);
    if (bin === "rex") return typeof closeResult === "function" ? closeResult() : closeResult;
    if (args[0] !== "ls") return { code: 0 };
    const mode = listings[Math.min(n++, listings.length - 1)] ?? "ok";
    if (mode === "fail") return { code: 1, stderr: "terminal-browser: boom\n" };
    if (mode === "throw") throw new Error("terminal-browser ls timed out");
    return {
      code: 0,
      stdout: JSON.stringify({
        self,
        browsers: [
          {
            key: "viewer",
            pane: { ...self, pane: "block:viewer" },
            splitDir: "right",
            tabs: [{ url: url.href }],
          },
        ],
      }),
    };
  };
  return { exec, self };
}

const RESPONSE_ENTRY = {
  id: "reply",
  type: "custom",
  customType: "interactive-response",
  data: { title: "Benchmark", blocks: [], followups: ["Rerun the benchmark."] },
};

for (const failure of ["fail", "throw"]) {
  test(`a ${failure === "fail" ? "failed" : "timed-out"} ownership lookup at open is retried before closing the split`, async () => {
    const log = [];
    const { exec, self } = rexExec({ listings: [failure, "ok"], log });
    const view = await openView("response", [RESPONSE_ENTRY], "view", exec, self.pane);
    assert.equal(await view.submit("id=1"), 200);
    const closes = log.filter(([bin]) => bin === "rex");
    assert.deepEqual(closes, [["rex", "block", "close", "block:viewer"]]);
  });
}

const PROTOTYPE_ENTRY = {
  id: "gallery",
  type: "custom",
  customType: "interactive-response",
  data: {
    title: "Shop",
    blocks: [],
    prototypes: [{ file: "site-1.html", name: "Design 1", html: "<p>one</p>" }],
  },
};

test("a prototype choice is sent to Pi and then closes only its Rex split", async () => {
  const log = [];
  const { exec, self } = rexExec({ log });
  const view = await openView("response", [PROTOTYPE_ENTRY], "view", exec, self.pane);
  assert.equal(await view.submit("id=1&note=Keep+this"), 200);
  assert.equal(view.sent.length, 1);
  assert.equal(view.sent[0].options.deliverAs, "followUp");
  assert.match(view.sent[0].text, /Design 1/);
  assert.deepEqual(
    log.filter(([bin]) => bin === "rex"),
    [["rex", "block", "close", "block:viewer"]],
  );
});

for (const [label, closeResult] of [
  ["returns an error", { code: 1, stderr: "rex: no such block\n" }],
  [
    "throws",
    () => {
      throw new Error("rex timed out");
    },
  ],
]) {
  test(`a rex block close that ${label} leaves the selection successful`, async () => {
    const log = [];
    const { exec, self } = rexExec({ closeResult, log });
    const view = await openView("response", [RESPONSE_ENTRY], "view", exec, self.pane);
    assert.equal(await view.submit("id=1"), 200);
    assert.match(view.draft(), /Regarding “Benchmark”: Rerun the benchmark\.$/);
    assert.equal(log.filter(([bin]) => bin === "rex").length, 1);
    assert.equal((await view.get()).code, 200, "the confirmation page stays available");
  });
}

test("a view replaced while its close is in progress does not close the new view's split", async () => {
  const log = [];
  const { exec, self } = rexExec({ log });
  let release;
  let signalEntered;
  const entered = new Promise((resolve) => (signalEntered = resolve));
  let listings = 0;
  const gated = async (bin, args, url) => {
    if (bin === "terminal-browser" && args[0] === "ls" && ++listings === 2) {
      const gate = new Promise((resolve) => (release = resolve));
      signalEntered();
      await gate;
    }
    return exec(bin, args, url);
  };
  const view = await openView("response", [RESPONSE_ENTRY], "view", gated, self.pane);
  const submitted = view.submit("id=1");
  await entered;
  await view.reopen();
  release();
  assert.equal(await submitted, 200);
  assert.deepEqual(
    log.filter(([bin]) => bin === "rex"),
    [],
  );
});
