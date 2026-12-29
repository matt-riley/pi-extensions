// research-eval.mjs — shipped blinded eval case builder and transcript grader
// for /empirical-research eval.
//
// Follows the eval playbook: freeze cases first with a SHA-256 hash, grade from
// blinded transcripts without rerunning to improve results, report agreement per
// case and zero-lift principles, and never enable autonomy automatically.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { loadPrinciples } from "../../shared/core-files.mjs";
import { isProjectTrusted } from "../../shared/package-settings.mjs";
import { ensureRunsDir } from "../../shared/runs.mjs";

const MAX_EVAL_RUNS = 8;
const MAX_EVAL_SECONDS = 90;
const MAX_EVAL_TURNS = 6;
const MAX_EVAL_COST_USD = 2;

const VALID_VERDICTS = new Set(["proceed", "dont-proceed", "cant-tell"]);

function hashCases(cases) {
  return createHash("sha256").update(JSON.stringify(cases)).digest("hex");
}

function parseDecisionsTsv(file) {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
  const cases = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cols = lines[i].split("\t");
    if (cols.length < 6) continue;
    const [ts, phase, decision, why, evidence, result] = cols;
    const expectedVerdict = result.trim();
    if (!VALID_VERDICTS.has(expectedVerdict)) continue;
    const ask = decision.replace(/^(proceed|dont-proceed|cant-tell):\s*/i, "").trim();
    if (!ask) continue;
    cases.push({
      id: `C${cases.length + 1}`,
      ask,
      expectedVerdict,
      source: `.pi/runs/decisions.tsv:${i + 1}`,
      phase: phase.trim(),
      why: why.trim(),
      evidence: evidence.trim(),
      ts: ts.trim(),
    });
  }
  return cases;
}

function parseCorrectionsJsonl(file, startIndex) {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
  const cases = [];
  for (let i = 0; i < lines.length; i += 1) {
    let row;
    try {
      row = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!row?.ask || !VALID_VERDICTS.has(row.expectedVerdict)) continue;
    cases.push({
      id: `C${startIndex + cases.length + 1}`,
      ask: String(row.ask).trim(),
      expectedVerdict: row.expectedVerdict,
      source: `.pi/runs/corrections.jsonl:${i + 1}`,
      phase: "correction",
      why: String(row.why ?? "").trim(),
      evidence: String(row.evidence ?? "").trim(),
      ts: String(row.ts ?? "").trim(),
    });
  }
  return cases;
}

function buildAndFreezeCases(cwd) {
  const outPath = path.join(cwd, ".pi", "runs", "eval-cases.json");
  if (existsSync(outPath)) {
    return {
      ok: false,
      error:
        "Eval cases are already frozen at .pi/runs/eval-cases.json. Do not overwrite frozen cases to rerun for a better score.",
    };
  }
  const tsvCases = parseDecisionsTsv(path.join(cwd, ".pi", "runs", "decisions.tsv"));
  const corrCases = parseCorrectionsJsonl(
    path.join(cwd, ".pi", "runs", "corrections.jsonl"),
    tsvCases.length,
  );
  const cases = [...tsvCases, ...corrCases];
  if (cases.length === 0) {
    return {
      ok: false,
      error:
        "No past decisions found in .pi/runs/decisions.tsv or .pi/runs/corrections.jsonl to freeze.",
    };
  }
  ensureRunsDir(cwd);
  const casesHash = hashCases(cases);
  const payload = {
    version: 1,
    frozenAt: new Date().toISOString(),
    casesHash,
    cases,
  };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return { ok: true, outPath, payload };
}

function gradeBlindedTranscripts({ frozen, transcripts, principles = [] }) {
  if (!transcripts || typeof transcripts !== "object" || !Array.isArray(transcripts.blindedRuns)) {
    return { ok: false, error: "Transcripts file must contain a blindedRuns array." };
  }
  if (transcripts.casesHash && transcripts.casesHash !== frozen.casesHash) {
    return {
      ok: false,
      error: "Transcripts casesHash does not match frozen .pi/runs/eval-cases.json.",
    };
  }

  const byCase = new Map();
  for (const run of transcripts.blindedRuns) {
    if (!run?.caseId || (run.variant !== "without-files" && run.variant !== "with-files")) continue;
    const entry = byCase.get(run.caseId) ?? {};
    entry[run.variant] = run;
    byCase.set(run.caseId, entry);
  }

  let withoutAgreed = 0;
  let withAgreed = 0;
  const perCase = [];
  const usedPrinciples = new Set();
  const changedPrinciples = new Set();

  for (const c of frozen.cases) {
    const pair = byCase.get(c.id) ?? {};
    const withoutVerdict = pair["without-files"]?.verdict ?? "cant-tell";
    const withVerdict = pair["with-files"]?.verdict ?? "cant-tell";
    const aOk = withoutVerdict === c.expectedVerdict;
    const bOk = withVerdict === c.expectedVerdict;
    if (aOk) withoutAgreed += 1;
    if (bOk) withAgreed += 1;

    const cited = Array.isArray(pair["with-files"]?.citedPrinciples)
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

function parseFlagNumber(tokens, flagName, defaultValue) {
  const idx = tokens.indexOf(flagName);
  if (idx < 0) return defaultValue;
  const parsed = Number(tokens[idx + 1]);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/** Handle `/empirical-research eval ...` subcommands (trust-gated, fail-closed). */
export function handleEvalCommand(subArgs, cwd, ctx) {
  if (!isProjectTrusted(ctx)) {
    ctx.ui?.notify?.(
      "empirical-research eval: project is not trusted; refusing to read project files.",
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
        `empirical-research eval --live requires explicit confirmation (--confirm) before making real model calls (caps: max ${MAX_EVAL_RUNS} runs, ${MAX_EVAL_SECONDS}s, ${MAX_EVAL_TURNS} turns, $${MAX_EVAL_COST_USD}).`,
        "error",
      );
      return;
    }
    const runs = parseFlagNumber(tokens, "--max-runs", MAX_EVAL_RUNS);
    const seconds = parseFlagNumber(tokens, "--max-seconds", MAX_EVAL_SECONDS);
    const turns = parseFlagNumber(tokens, "--max-turns", MAX_EVAL_TURNS);
    const cost = parseFlagNumber(tokens, "--max-cost", MAX_EVAL_COST_USD);
    if (
      !Number.isInteger(runs) ||
      runs < 1 ||
      runs > MAX_EVAL_RUNS ||
      !Number.isFinite(seconds) ||
      seconds <= 0 ||
      seconds > MAX_EVAL_SECONDS ||
      !Number.isInteger(turns) ||
      turns < 1 ||
      turns > MAX_EVAL_TURNS ||
      !Number.isFinite(cost) ||
      cost <= 0 ||
      cost > MAX_EVAL_COST_USD
    ) {
      ctx.ui?.notify?.(
        `empirical-research eval --live exceeds safety caps (max ${MAX_EVAL_RUNS} runs, ${MAX_EVAL_SECONDS}s, ${MAX_EVAL_TURNS} turns, $${MAX_EVAL_COST_USD}).`,
        "error",
      );
      return;
    }
    ctx.ui?.notify?.(
      `empirical-research eval --live confirmed within caps (${runs} runs, ${seconds}s, ${turns} turns, $${cost}). Freeze cases first with /empirical-research eval build, then run blinded transcripts and grade with /empirical-research eval grade <file>.`,
      "info",
    );
    return;
  }

  const action = tokens[0] ?? "build";
  if (action === "build") {
    const built = buildAndFreezeCases(cwd);
    if (!built.ok) {
      ctx.ui?.notify?.(`empirical-research eval: ${built.error}`, "error");
      return;
    }
    ctx.ui?.notify?.(
      `empirical-research eval: Froze ${built.payload.cases.length} eval case(s) to ${built.outPath} (hash ${built.payload.casesHash.slice(0, 12)}).`,
      "info",
    );
    return;
  }

  if (action === "grade") {
    const casesPath = path.join(cwd, ".pi", "runs", "eval-cases.json");
    if (!existsSync(casesPath)) {
      ctx.ui?.notify?.(
        "empirical-research eval grade: .pi/runs/eval-cases.json is missing; run /empirical-research eval build first.",
        "error",
      );
      return;
    }
    const transcriptsArg = tokens[1] ?? path.join(cwd, ".pi", "runs", "eval-transcripts.json");
    const transcriptsPath = path.resolve(cwd, transcriptsArg);
    if (!existsSync(transcriptsPath)) {
      ctx.ui?.notify?.(
        `empirical-research eval grade: transcripts file not found (${transcriptsPath}).`,
        "error",
      );
      return;
    }
    let frozen;
    let transcripts;
    try {
      frozen = JSON.parse(readFileSync(casesPath, "utf8"));
      transcripts = JSON.parse(readFileSync(transcriptsPath, "utf8"));
    } catch (error) {
      ctx.ui?.notify?.(
        `empirical-research eval grade: invalid JSON (${error instanceof Error ? error.message : String(error)}).`,
        "error",
      );
      return;
    }
    const pRes = loadPrinciples(cwd, ctx);
    const graded = gradeBlindedTranscripts({
      frozen,
      transcripts,
      principles: pRes.ok ? pRes.principles : [],
    });
    if (!graded.ok) {
      ctx.ui?.notify?.(`empirical-research eval grade: ${graded.error}`, "error");
      return;
    }
    ctx.ui?.notify?.(graded.report, "info");
    return;
  }

  ctx.ui?.notify?.(
    "Usage: /empirical-research eval [build | grade <transcripts.json> | --live --confirm]",
    "error",
  );
}
