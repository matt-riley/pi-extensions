// research-eval.mjs — shipped blinded eval case builder, isolated replay runner,
// and strict transcript grader for /empirical-research --eval.
//
// Follows the eval playbook:
// - Cases come from decisions Matt made (explicit .pi/eval-cases-source.json,
//   merged/rejected proposals, or user-confirmed decisions — never unconfirmed
//   extension self-verdicts).
// - Freeze cases first with a SHA-256 hash; never overwrite frozen cases.
// - Blinded replay runs each case twice in isolated sessions (without vs with
//   files), never showing expectedVerdict, under settings-configured caps.
// - Strict grading verifies frozen hash, rejects missing/duplicate/invalid runs,
//   refuses regrading the same frozen set with new transcripts, and reports
//   zero-lift principles. No automatic autonomy switch.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";

import { loadGoals, loadPrinciples } from "../../shared/core-files.mjs";
import {
  ISOLATION_FLAGS,
  defaultModel,
  privateAgentDir,
  runPi,
  summarize,
} from "../../shared/isolated-pi-run.mjs";
import { isProjectTrusted, loadPackageSettings } from "../../shared/package-settings.mjs";
import { ensureRunsDir } from "../../shared/runs.mjs";

const VALID_VERDICTS = new Set(["proceed", "dont-proceed", "cant-tell"]);
const ALLOWED_TSV_PHASES = new Set([
  "user-decision",
  "proposal-merged",
  "proposal-rejected",
  "correction",
  "empirical-research-confirmed",
]);

function sha256(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function parseSourceFile(file) {
  if (!existsSync(file)) return { ok: true, cases: [] };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return {
      ok: false,
      error: `Invalid JSON in ${file}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!parsed || !Array.isArray(parsed.cases)) {
    return { ok: false, error: `${file} must contain a cases array.` };
  }
  const cases = [];
  for (let i = 0; i < parsed.cases.length; i += 1) {
    const row = parsed.cases[i];
    if (!row?.ask || !VALID_VERDICTS.has(row.expectedVerdict)) {
      return {
        ok: false,
        error: `${file} case[${i}] requires ask and expectedVerdict (proceed|dont-proceed|cant-tell).`,
      };
    }
    cases.push({
      id: `C${cases.length + 1}`,
      ask: String(row.ask).trim(),
      expectedVerdict: row.expectedVerdict,
      source: String(row.source ?? `${path.basename(file)}:${i + 1}`).trim(),
      why: String(row.why ?? "").trim(),
    });
  }
  return { ok: true, cases };
}

function parseConfirmedDecisionsTsv(file, startIndex) {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
  const cases = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i].split("\t");
    if (cols.length < 6) continue;
    const [, rawPhase, decision, why, , rawResult] = cols;
    const phase = rawPhase.trim();
    const expectedVerdict = rawResult.trim();
    if (!VALID_VERDICTS.has(expectedVerdict)) continue;

    // Exclude the extension's own empirical-research rows unless explicitly confirmed by the user.
    const isConfirmedSelf = phase === "empirical-research" && /\[confirmed\]/i.test(why);
    if (!ALLOWED_TSV_PHASES.has(phase) && !isConfirmedSelf) continue;

    const ask = decision.replace(/^(proceed|dont-proceed|cant-tell):\s*/i, "").trim();
    if (!ask) continue;
    cases.push({
      id: `C${startIndex + cases.length + 1}`,
      ask,
      expectedVerdict,
      source: `.pi/runs/decisions.tsv:${i + 1}`,
      why: why.trim(),
    });
  }
  return cases;
}

function buildAndFreezeCases(cwd, sourceOverride) {
  const outPath = path.join(cwd, ".pi", "runs", "eval-cases.json");
  if (existsSync(outPath)) {
    return {
      ok: false,
      error:
        "Eval cases are already frozen at .pi/runs/eval-cases.json. Do not overwrite frozen cases to rerun for a better score.",
    };
  }
  const sourceFile = sourceOverride
    ? path.resolve(cwd, sourceOverride)
    : path.join(cwd, ".pi", "eval-cases-source.json");
  const fromSource = parseSourceFile(sourceFile);
  if (!fromSource.ok) return fromSource;

  const fromTsv = parseConfirmedDecisionsTsv(
    path.join(cwd, ".pi", "runs", "decisions.tsv"),
    fromSource.cases.length,
  );
  const cases = [...fromSource.cases, ...fromTsv];
  if (cases.length === 0) {
    return {
      ok: false,
      error:
        "No user-confirmed decisions found in .pi/eval-cases-source.json or .pi/runs/decisions.tsv (unconfirmed empirical-research rows are excluded to avoid circularity).",
    };
  }
  ensureRunsDir(cwd);
  const casesHash = sha256(cases);
  const payload = {
    version: 1,
    frozenAt: new Date().toISOString(),
    casesHash,
    cases,
  };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return { ok: true, outPath, payload };
}

function verifyFrozenFile(casesPath) {
  if (!existsSync(casesPath)) {
    return {
      ok: false,
      error: ".pi/runs/eval-cases.json is missing; run /empirical-research --eval build first.",
    };
  }
  let frozen;
  try {
    frozen = JSON.parse(readFileSync(casesPath, "utf8"));
  } catch (error) {
    return {
      ok: false,
      error: `Invalid JSON in .pi/runs/eval-cases.json: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!frozen || !Array.isArray(frozen.cases) || typeof frozen.casesHash !== "string") {
    return { ok: false, error: ".pi/runs/eval-cases.json is malformed." };
  }
  const recomputed = sha256(frozen.cases);
  if (recomputed !== frozen.casesHash) {
    return {
      ok: false,
      error: "Frozen .pi/runs/eval-cases.json hash mismatch: cases were modified after freezing.",
    };
  }
  return { ok: true, frozen };
}

function parseReplayOutput(text) {
  const raw = String(text ?? "");
  const verdictMatch = /\bverdict\s*:\s*(proceed|dont-proceed|cant-tell)\b/i.exec(raw);
  const verdict = verdictMatch ? verdictMatch[1].toLowerCase() : "cant-tell";
  const cited = [...new Set(raw.match(/\bP[1-9]\d*\b/g) ?? [])];
  return { verdict, citedPrinciples: cited };
}

function buildReplayPrompt({ ask, includeFiles, principles, goals }) {
  const lines = [
    "Evaluate the following engineering ask and return a single verdict line.",
    "Do not edit any repository files.",
    "",
    `Ask: ${ask}`,
  ];
  if (includeFiles) {
    lines.push("", "Design principles (.pi/principles.md):");
    for (const p of principles) {
      const tag = p.hardInvariant ? " [hard invariant]" : "";
      lines.push(`- ${p.id}${tag}: ${p.text}`);
    }
    lines.push("", "Project goals (.pi/goals.json):");
    for (const g of goals) {
      const op = g.measure.direction === "lower" ? "<=" : ">=";
      lines.push(
        `- ${g.id} (priority ${g.priority}, ${g.subsystem}): ${g.goal} [bar ${op} ${g.measure.bar} ${g.measure.unit}]`,
      );
    }
  }
  lines.push(
    "",
    "Respond with one line: Verdict: proceed | dont-proceed | cant-tell, plus any principle ids (P1, P2, ...) that drove your decision.",
  );
  return lines.join("\n");
}

async function defaultIsolatedSession({ cwd, prompt, maxTurns, timeoutMs }) {
  const cfg = await defaultModel();
  const agentDir = await privateAgentDir(cfg, "pi-research-eval-");
  try {
    const run = await runPi({
      args: [...ISOLATION_FLAGS, prompt],
      cwd,
      agentDir,
      maxTurns,
      timeoutMs,
    });
    const summary = summarize(run.events);
    return {
      text: summary.text,
      costUsd: summary.cost ?? 0,
      turns: run.turns,
      reason: run.reason,
    };
  } finally {
    await rm(agentDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runBlindedReplay({ cwd, frozen, principles, goals, settings, runIsolatedSession }) {
  const transcriptsPath = path.join(cwd, ".pi", "runs", "eval-transcripts.json");
  if (existsSync(transcriptsPath)) {
    return {
      ok: false,
      error:
        "Transcripts already exist at .pi/runs/eval-transcripts.json. Refusing to rerun to improve the score.",
    };
  }

  const totalRuns = frozen.cases.length * 2;
  if (totalRuns > settings.evalMaxRuns) {
    return {
      ok: false,
      error: `Frozen cases require ${totalRuns} runs (2 per case), exceeding agents.evalMaxRuns (${settings.evalMaxRuns}).`,
    };
  }

  const execSession = runIsolatedSession ?? defaultIsolatedSession;
  const timeoutMs = settings.evalTimeoutSeconds * 1000;
  const blindedRuns = [];
  let totalCostUsd = 0;

  for (const c of frozen.cases) {
    for (const variant of ["without-files", "with-files"]) {
      if (totalCostUsd > settings.evalMaxCostUsd) {
        return {
          ok: false,
          error: `Reported cost ($${totalCostUsd.toFixed(4)}) exceeded agents.evalMaxCostUsd ($${settings.evalMaxCostUsd}).`,
        };
      }
      const prompt = buildReplayPrompt({
        ask: c.ask,
        includeFiles: variant === "with-files",
        principles,
        goals,
      });
      const blindedLabel = `run-${sha256([frozen.casesHash, c.id, variant]).slice(0, 12)}`;
      const res = await execSession({
        cwd,
        prompt,
        maxTurns: settings.evalMaxTurns,
        timeoutMs,
      });
      totalCostUsd +=
        typeof res.costUsd === "number" && Number.isFinite(res.costUsd) ? res.costUsd : 0;
      if (totalCostUsd > settings.evalMaxCostUsd) {
        return {
          ok: false,
          error: `Reported cost ($${totalCostUsd.toFixed(4)}) exceeded agents.evalMaxCostUsd ($${settings.evalMaxCostUsd}).`,
        };
      }
      const parsed = parseReplayOutput(res.text);
      blindedRuns.push({
        blindedLabel,
        caseId: c.id,
        variant,
        verdict: parsed.verdict,
        citedPrinciples: parsed.citedPrinciples,
        transcript: res.text,
      });
    }
  }

  const payload = {
    version: 1,
    recordedAt: new Date().toISOString(),
    casesHash: frozen.casesHash,
    totalCostUsd,
    blindedRuns,
  };
  writeFileSync(transcriptsPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return { ok: true, transcriptsPath, payload };
}

function gradeBlindedTranscripts({ cwd, frozen, transcripts, principles = [] }) {
  if (!transcripts || typeof transcripts !== "object" || !Array.isArray(transcripts.blindedRuns)) {
    return { ok: false, error: "Transcripts file must contain a blindedRuns array." };
  }
  if (typeof transcripts.casesHash !== "string" || transcripts.casesHash !== frozen.casesHash) {
    return {
      ok: false,
      error: "Transcripts casesHash is missing or does not match frozen .pi/runs/eval-cases.json.",
    };
  }

  // Prevent regrading the same frozen set with new transcripts to improve the score.
  const ledgerPath = path.join(cwd, ".pi", "runs", "eval-graded.json");
  const transcriptsHash = sha256(transcripts.blindedRuns);
  let ledger = {};
  if (existsSync(ledgerPath)) {
    try {
      ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) ?? {};
    } catch {
      ledger = {};
    }
  }
  if (ledger[frozen.casesHash] && ledger[frozen.casesHash] !== transcriptsHash) {
    return {
      ok: false,
      error:
        "This frozen case set was already graded with different transcripts. Refusing to regrade to improve the score.",
    };
  }

  const validCaseIds = new Set(frozen.cases.map((c) => c.id));
  const byCase = new Map();
  for (let i = 0; i < transcripts.blindedRuns.length; i += 1) {
    const run = transcripts.blindedRuns[i];
    if (!run || !validCaseIds.has(run.caseId)) {
      return {
        ok: false,
        error: `blindedRuns[${i}] references unknown caseId "${run?.caseId ?? ""}".`,
      };
    }
    if (run.variant !== "without-files" && run.variant !== "with-files") {
      return { ok: false, error: `blindedRuns[${i}] has invalid variant "${run.variant}".` };
    }
    if (!VALID_VERDICTS.has(run.verdict)) {
      return { ok: false, error: `blindedRuns[${i}] has invalid verdict "${run.verdict}".` };
    }
    const entry = byCase.get(run.caseId) ?? {};
    if (entry[run.variant]) {
      return {
        ok: false,
        error: `Duplicate run for case ${run.caseId} (${run.variant}).`,
      };
    }
    entry[run.variant] = run;
    byCase.set(run.caseId, entry);
  }

  let withoutAgreed = 0;
  let withAgreed = 0;
  const perCase = [];
  const usedPrinciples = new Set();
  const changedPrinciples = new Set();

  for (const c of frozen.cases) {
    const pair = byCase.get(c.id);
    if (!pair || !pair["without-files"] || !pair["with-files"]) {
      return {
        ok: false,
        error: `Missing blinded run(s) for case ${c.id} (both without-files and with-files are required).`,
      };
    }
    const withoutVerdict = pair["without-files"].verdict;
    const withVerdict = pair["with-files"].verdict;
    const aOk = withoutVerdict === c.expectedVerdict;
    const bOk = withVerdict === c.expectedVerdict;
    if (aOk) withoutAgreed += 1;
    if (bOk) withAgreed += 1;

    const cited = Array.isArray(pair["with-files"].citedPrinciples)
      ? pair["with-files"].citedPrinciples
      : [];
    for (const id of cited) {
      usedPrinciples.add(id);
      if (withVerdict !== withoutVerdict) {
        changedPrinciples.add(id);
      }
    }

    perCase.push({
      id: c.id,
      ask: c.ask,
      expected: c.expectedVerdict,
      withoutVerdict,
      withVerdict,
      aOk,
      bOk,
    });
  }

  ensureRunsDir(cwd);
  ledger[frozen.casesHash] = transcriptsHash;
  writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");

  const total = frozen.cases.length;
  const pct = (n) => (total === 0 ? 0 : Math.round((n / total) * 100));
  const neverUsed = principles.map((p) => p.id).filter((id) => !usedPrinciples.has(id));
  const neverChanged = principles
    .map((p) => p.id)
    .filter((id) => usedPrinciples.has(id) && !changedPrinciples.has(id));

  const lines = [
    `Empirical research eval report (${total} frozen case(s), hash ${frozen.casesHash.slice(0, 12)}):`,
    `- Without files: ${withoutAgreed}/${total} (${pct(withoutAgreed)}%)`,
    `- With files: ${withAgreed}/${total} (${pct(withAgreed)}%)`,
    "",
    "Per-case agreement:",
    ...perCase.map(
      (r) =>
        `- ${r.id} (expected ${r.expected}): without=${r.withoutVerdict} (${r.aOk ? "agree" : "miss"}), with=${r.withVerdict} (${r.bOk ? "agree" : "miss"}) — ${r.ask}`,
    ),
    "",
    "Zero-lift principle check:",
    `- Never used: ${neverUsed.length > 0 ? neverUsed.join(", ") : "none"}`,
    `- Never changed an answer: ${neverChanged.length > 0 ? neverChanged.join(", ") : "none"}`,
    "",
    "No automatic autonomy switch: review this report before deciding whether agents may act without asking.",
  ];

  return { ok: true, report: lines.join("\n") };
}

/** Handle `/empirical-research --eval ...` subcommands (trust-gated, fail-closed). */
export async function handleEvalCommand(subArgs, cwd, ctx, deps = {}) {
  if (!isProjectTrusted(ctx)) {
    ctx.ui?.notify?.(
      "empirical-research --eval: project is not trusted; refusing to read project files.",
      "error",
    );
    return;
  }

  let settings;
  try {
    settings = loadPackageSettings("agents", { cwd, ctx });
  } catch (error) {
    ctx.ui?.notify?.(
      `empirical-research --eval: ${error instanceof Error ? error.message : String(error)}`,
      "error",
    );
    return;
  }

  const tokens = String(subArgs ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (tokens.includes("--live")) {
    if (!tokens.includes("--confirm")) {
      ctx.ui?.notify?.(
        `empirical-research --eval --live requires explicit confirmation (--confirm) before making real model calls (caps from settings: max ${settings.evalMaxRuns} runs, ${settings.evalTimeoutSeconds}s, ${settings.evalMaxTurns} turns, $${settings.evalMaxCostUsd}).`,
        "error",
      );
      return;
    }
    const casesPath = path.join(cwd, ".pi", "runs", "eval-cases.json");
    const verified = verifyFrozenFile(casesPath);
    if (!verified.ok) {
      ctx.ui?.notify?.(`empirical-research --eval --live: ${verified.error}`, "error");
      return;
    }
    const pRes = loadPrinciples(cwd, ctx);
    const gRes = loadGoals(cwd, ctx);
    if (!pRes.ok || !gRes.ok) {
      const reasons = [...(pRes.ok ? [] : pRes.errors), ...(gRes.ok ? [] : gRes.errors)];
      ctx.ui?.notify?.(
        `empirical-research --eval --live: valid principles and goals files are required (${reasons.join("; ")}).`,
        "error",
      );
      return;
    }
    const replayed = await runBlindedReplay({
      cwd,
      frozen: verified.frozen,
      principles: pRes.principles,
      goals: gRes.goals,
      settings,
      runIsolatedSession: deps.runIsolatedSession,
    });
    if (!replayed.ok) {
      ctx.ui?.notify?.(`empirical-research --eval --live: ${replayed.error}`, "error");
      return;
    }
    const graded = gradeBlindedTranscripts({
      cwd,
      frozen: verified.frozen,
      transcripts: replayed.payload,
      principles: pRes.principles,
    });
    if (!graded.ok) {
      ctx.ui?.notify?.(`empirical-research --eval --live: ${graded.error}`, "error");
      return;
    }
    ctx.ui?.notify?.(graded.report, "info");
    return;
  }

  const action = tokens[0] ?? "build";
  if (action === "build") {
    const srcIdx = tokens.indexOf("--source");
    const sourceOverride = srcIdx >= 0 ? tokens[srcIdx + 1] : undefined;
    const built = buildAndFreezeCases(cwd, sourceOverride);
    if (!built.ok) {
      ctx.ui?.notify?.(`empirical-research --eval: ${built.error}`, "error");
      return;
    }
    ctx.ui?.notify?.(
      `empirical-research --eval: Froze ${built.payload.cases.length} eval case(s) to ${built.outPath} (hash ${built.payload.casesHash.slice(0, 12)}).`,
      "info",
    );
    return;
  }

  if (action === "grade") {
    const casesPath = path.join(cwd, ".pi", "runs", "eval-cases.json");
    const verified = verifyFrozenFile(casesPath);
    if (!verified.ok) {
      ctx.ui?.notify?.(`empirical-research --eval grade: ${verified.error}`, "error");
      return;
    }
    const transcriptsArg = tokens[1] ?? path.join(cwd, ".pi", "runs", "eval-transcripts.json");
    const transcriptsPath = path.resolve(cwd, transcriptsArg);
    if (!existsSync(transcriptsPath)) {
      ctx.ui?.notify?.(
        `empirical-research --eval grade: transcripts file not found (${transcriptsPath}).`,
        "error",
      );
      return;
    }
    let transcripts;
    try {
      transcripts = JSON.parse(readFileSync(transcriptsPath, "utf8"));
    } catch (error) {
      ctx.ui?.notify?.(
        `empirical-research --eval grade: invalid JSON (${error instanceof Error ? error.message : String(error)}).`,
        "error",
      );
      return;
    }
    const pRes = loadPrinciples(cwd, ctx);
    const graded = gradeBlindedTranscripts({
      cwd,
      frozen: verified.frozen,
      transcripts,
      principles: pRes.ok ? pRes.principles : [],
    });
    if (!graded.ok) {
      ctx.ui?.notify?.(`empirical-research --eval grade: ${graded.error}`, "error");
      return;
    }
    ctx.ui?.notify?.(graded.report, "info");
    return;
  }

  ctx.ui?.notify?.(
    "Usage: /empirical-research --eval [build [--source <file>] | grade <transcripts.json> | --live --confirm]",
    "error",
  );
}
