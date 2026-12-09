import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

import { comparisonScripts, comparisonStyles, comparisonSections } from "./comparison.mjs";

import { gallery, selectionMessage } from "./prototypes.mjs";
import { responseSections } from "./response.mjs";

const viewTypes = {
  compare: "design-comparison",
  review: "review-view",
  response: "interactive-response",
};

const sample = [
  {
    id: 1,
    file: "src/cache.ts",
    text: "Concurrent misses start two loads for the same key.",
    evidence: ["return load(key)"],
  },
  {
    id: 2,
    file: "src/cache.ts",
    text: "An empty cached value triggers another load.",
    evidence: ["if (!cached)"],
  },
];

export function reviewRows(result, diff) {
  const files = String(diff)
    .split(/^diff --git /m)
    .map((section) => ({
      file: /^\+\+\+ b\/(.+)$/m.exec(section)?.[1] ?? /^--- a\/(.+)$/m.exec(section)?.[1],
      body: section,
    }));
  return [...result.kept, ...result.dropped].map((entry) => {
    const evidence = entry.quote.quotes;
    const matches = files.filter(
      ({ file, body }) =>
        file &&
        (entry.text.includes(file) || (evidence.length && evidence.every((q) => body.includes(q)))),
    );
    return {
      id: entry.index + 1,
      file: matches.length === 1 ? matches[0].file : "Unassigned",
      text: entry.text,
      evidence,
      status: entry.reason ?? "Retained",
    };
  });
}

// OSC 8 hyperlink whose visible text is the URL itself, for terminals that make links clickable.
// C0 controls (ESC, BEL, ...), DEL and C1 controls (including the C1 string
// terminator) could end the OSC 8 sequence early and inject terminal commands.
// oxlint-disable-next-line no-control-regex -- stripping control characters is the point.
const OSC8_UNSAFE = /[\u0000-\u001f\u007f-\u009f]/g;

function osc8Link(url) {
  const safe = String(url).replace(OSC8_UNSAFE, "");
  return `\x1b]8;;${safe}\x1b\\${safe}\x1b]8;;\x1b\\`;
}

function escape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function reviewPage(rows, demo) {
  const groups = Map.groupBy(rows, (row) => row.file);
  const sections = [...groups]
    .map(
      ([file, items]) =>
        `<section><h2>${escape(file)}</h2>${items
          .map(
            (row) =>
              `<article><label><input type="checkbox" name="id" value="${row.id}"><span><small>#${row.id} · ${escape(row.status ?? "Example")}</small>${escape(row.text)}</span></label>
    ${row.evidence.length ? `<details><summary>Quoted code</summary>${row.evidence.map((q) => `<pre>${escape(q)}</pre>`).join("")}</details>` : ""}</article>`,
          )
          .join("")}</section>`,
    )
    .join("");
  return page(demo ? "Sample review" : "Review findings", sections, "Discuss selected in Pi");
}

function page(title, sections, action) {
  const slots = {
    title: escape(title),
    sections,
    action: action ? `<footer><button>${escape(action)}</button></footer>` : "",
  };
  return readFileSync(new URL("./view.html", import.meta.url), "utf8").replace(
    /{{(action|title|sections)}}/g,
    (_, key) => slots[key],
  );
}

const OPEN_TIMEOUT_MS = 15000;

// v0.16.6 treats --no-merge as "don't adopt a neighbouring browser" (cli/src/main.ts
// takeBoolFlag / tryAdopt). After 68828db, merging is gone and the same flag is an
// unknown option: fail() prints to stderr and exits 1 before any pane is opened.
function noMergeUnsupported(result) {
  return result.code !== 0 && /\bunknown option --no-merge\b/.test(result.stderr ?? "");
}

async function openTerminalBrowser(pi, url) {
  const args = ["open", url, "--split", "right"];
  const first = await pi.exec("terminal-browser", [...args, "--no-merge"], {
    timeout: OPEN_TIMEOUT_MS,
  });
  if (first.code === 0) return;
  if (!noMergeUnsupported(first)) {
    throw new Error(first.stderr?.trim() || "terminal-browser could not open the split");
  }
  const retry = await pi.exec("terminal-browser", args, { timeout: OPEN_TIMEOUT_MS });
  if (retry.code !== 0) {
    throw new Error(retry.stderr?.trim() || "terminal-browser could not open the split");
  }
}

async function rexViewPane(pi, url, rexBlock) {
  if (!rexBlock) return;
  try {
    const result = await pi.exec("terminal-browser", ["ls", "--json"], { timeout: 3000 });
    if (result.code !== 0) return;
    const { self, browsers } = JSON.parse(result.stdout);
    if (self?.pane !== rexBlock) return;
    const matches = browsers.filter(
      ({ key, pane, splitDir, tabs }) =>
        typeof key === "string" &&
        pane?.tab === self.tab &&
        typeof pane?.pane === "string" &&
        /^block:[a-z0-9-]+$/i.test(pane.pane) &&
        pane.pane !== rexBlock &&
        splitDir === "right" &&
        tabs?.length === 1 &&
        tabs[0]?.url === url,
    );
    if (matches.length === 1) return { key: matches[0].key, id: matches[0].pane.pane };
  } catch {
    // A missing or older browser CLI leaves the view open.
  }
}

export function installReviewView(pi, makeServer = createServer, rexBlock = process.env.REX_BLOCK) {
  let active;
  function close() {
    active?.close();
    active?.closeAllConnections();
    active = undefined;
  }
  pi.on("session_shutdown", close);
  pi.on("session_start", close);
  async function open(mode, ctx) {
    if (!ctx.hasUI) return;
    const demo = mode === "demo";
    if (!["", "compare", "review", "response", "demo"].includes(mode))
      return ctx.ui.notify("Usage: /view [response|compare|review|demo]", "info");
    function latest() {
      return ctx.sessionManager.getBranch().findLast((entry) => {
        if (entry.type !== "custom") return false;
        return mode
          ? entry.customType === viewTypes[mode]
          : Object.values(viewTypes).includes(entry.customType);
      });
    }
    const entry = demo ? undefined : latest();
    if (!demo && !entry) {
      const hint =
        mode === "compare"
          ? "Ask Pi to use compare_designs first."
          : "No saved result for this view. Try /view demo.";
      return ctx.ui.notify(hint, "info");
    }
    const compare = entry?.customType === "design-comparison";
    const response = entry?.customType === viewTypes.response;
    const rich = compare || response;
    let rows = demo ? sample : entry?.data?.rows;
    if (compare) rows = entry.data.options.map((option, index) => ({ ...option, id: index + 1 }));
    if (response) rows = (entry.data.followups ?? []).map((text, i) => ({ text, id: i + 1 }));
    const prototypes = response ? entry.data.prototypes : undefined;
    if (prototypes) rows = prototypes.map((p, i) => ({ ...p, id: i + 1 }));
    if (!response && !rows?.length)
      return ctx.ui.notify("Run verify_findings first, or try /view demo.", "info");
    close();
    const path = "/" + randomUUID();
    const nonce = randomUUID();
    function render() {
      if (prototypes)
        return page(
          entry.data.title,
          responseSections(entry.data, nonce, escape) + gallery(prototypes, path, escape),
          "Use selected prototype",
        );
      if (response)
        return page(
          entry.data.title,
          responseSections(entry.data, nonce, escape),
          rows.length ? "Draft follow-up in Pi" : "",
        );
      if (compare)
        return page(
          entry.data.question,
          comparisonSections(entry.data, nonce, escape),
          "Plan the first slice",
        );
      return reviewPage(rows, demo);
    }
    let origin;
    let ownedPane;
    let used = false;
    async function dismissPane() {
      // Ownership is recorded once, just after opening. If that lookup failed
      // or timed out, look it up again with the same safety checks.
      const owned = (await ownedPane) ?? (await rexViewPane(pi, origin + path, rexBlock));
      if (!owned || active !== server) return;
      const current = await rexViewPane(pi, origin + path, rexBlock);
      if (active !== server || current?.id !== owned.id || current.key !== owned.key) return;
      try {
        await pi.exec("rex", ["block", "close", owned.id], { timeout: 3000 });
      } catch {
        // The selection already succeeded. The confirmation stays available.
      }
    }
    const server = makeServer(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      if (active !== server || "http://" + req.headers.host !== origin)
        return res.writeHead(404).end();
      if (prototypes && req.method === "GET" && req.url.startsWith(path + "/prototype/")) {
        const preview = rows.find((row) => req.url === path + "/prototype/" + row.id);
        if (!preview) return res.writeHead(404).end();
        res.setHeader(
          "Content-Security-Policy",
          "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'",
        );
        res.setHeader("Referrer-Policy", "no-referrer");
        return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(preview.html);
      }
      res.setHeader(
        "Content-Security-Policy",
        `default-src 'none'; style-src 'unsafe-inline' ${rich ? comparisonStyles : ""}; script-src ${rich ? "'nonce-" + nonce + "' " + comparisonScripts : "'none'"}; frame-src ${prototypes ? "'self'" : "'none'"}; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      );
      res.setHeader("Referrer-Policy", "same-origin");
      if (req.url !== path) {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(render());
        return;
      }
      if (req.method !== "POST" || req.headers.origin !== origin) {
        res.writeHead(403).end();
        return;
      }
      try {
        let body = "";
        for await (const chunk of req) {
          body += chunk;
          if (body.length > (prototypes ? 16000 : 512)) return res.writeHead(413).end();
        }
        const fields = new URLSearchParams(body);
        const ids = fields.getAll("id");
        const selected = rows.filter((row) => ids.includes(String(row.id)));
        if (rich && (ids.length !== 1 || selected.length !== 1))
          return res.writeHead(400).end("Choose one approach.");
        if (!selected.length)
          return res.writeHead(400).end("Select a finding. Go back to try again.");
        if (used || active !== server || (!demo && latest()?.id !== entry.id)) {
          return res.writeHead(409).end("This view has expired. Open /view again.");
        }
        if (prototypes) {
          const note = (fields.get("note") ?? "").trim();
          if (note.length > 1000) return res.writeHead(400).end("Shorten the note.");
          used = true;
          try {
            await pi.sendUserMessage(selectionMessage(entry, selected[0], note), {
              deliverAs: "followUp",
            });
          } catch {
            used = false;
            return res.writeHead(503).end("Could not send the choice. Go back to retry.");
          }
          res.end("Selection sent to Pi.");
          return dismissPane();
        }
        const draft = ctx.ui.getEditorText();
        let followup;
        if (response) followup = `Regarding “${entry.data.title}”: ${selected[0].text}`;
        else
          followup = compare
            ? `Plan the first implementation slice for “${selected[0].name}” in this design comparison: ${entry.data.question}\nBenefit: ${selected[0].benefit}\nTrade-off: ${selected[0].cost}`
            : (demo ? "Discuss these sample findings:" : "Discuss these review findings:") +
              "\n" +
              selected.map((row) => `- #${row.id} [${row.file}] ${row.text}`).join("\n");
        ctx.ui.setEditorText(draft ? draft + "\n\n" + followup : followup);
        used = true;
        res.end("Added to the Pi editor. Return to Pi to continue.");
        await dismissPane();
      } catch {
        res.writeHead(500).end("Could not add the selection to Pi.");
      }
    });
    active = server;
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
      });
      if (active !== server) return;
      origin = "http://127.0.0.1:" + server.address().port;
      await openTerminalBrowser(pi, origin + path);
      if (active === server && rows?.length) ownedPane = rexViewPane(pi, origin + path, rexBlock);
    } catch (error) {
      if (active === server) {
        const warning = response
          ? "Response saved. Could not open the pane: " +
            error.message +
            ". Retry with /view response."
          : "Review pane: " + error.message;
        // Keep serving so the link in the warning still opens the page.
        const link = origin ? "\nOpen " + osc8Link(origin + path) : "";
        if (!origin) close();
        ctx.ui.notify(warning + link, "warning");
      }
    }
  }
  pi.registerCommand("view", {
    description:
      "Open the latest interactive response, comparison or review (/view response, /view review, /view compare, /view demo)",
    handler: (args, ctx) => open(args.trim(), ctx),
  });
  pi.registerCommand("view-design", {
    description: "Open the latest saved design comparison",
    handler: (_args, ctx) => open("compare", ctx),
  });
  return open;
}
