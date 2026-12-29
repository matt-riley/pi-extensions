// policy-bash.mjs — what a shell command actually runs: indirection through
// interpreters and script files, source-text heuristics, and the per-segment verdict.

import path from "node:path";
import { homedir } from "node:os";
import {
  collectSubstitutions,
  findHead,
  splitSegments,
  stripHeredocs,
  tokenize,
} from "../../shared/shell-parse.mjs";
import { AWK_SIDE_EFFECT } from "../../shared/bash-policy.mjs";

import { worst, worstOf } from "./policy-verdict.mjs";
import { resolvedTarget, isSecretPath, isEnvFile, classifyTarget } from "./policy-targets.mjs";
import {
  CLASS_VERDICT,
  SHAPE_CLASS_OVERRIDE,
  SHAPE_DEFAULT,
  READ_HEADS,
  NETWORK_HEADS,
  UPLOAD_FLAGS,
  INTERPRETER_HEADS,
  nonFlagArgs,
  detectShapes,
} from "./policy-shapes.mjs";

// Each interpreter's inline-code flag: a shell's -e is errexit, not code.
const INLINE_FLAGS = {
  shell: new Set(["-c"]),
  python: new Set(["-c"]),
  ruby: new Set(["-e"]),
  perl: new Set(["-e", "-E"]),
  php: new Set(["-r"]),
  osascript: new Set(["-e"]),
  js: new Set(["-e", "--eval", "-p", "--print"]),
};
const FAMILY = { python3: "python", python: "python", ruby: "ruby", perl: "perl", php: "php" };
const inlineFlags = (head) => {
  let family;
  if (SHELL_HEADS.has(head)) family = "shell";
  else if (head === "osascript") family = "osascript";
  else family = FAMILY[head] ?? "js";
  return INLINE_FLAGS[family];
};
const SCRIPT_FILE = /\.(mjs|cjs|js|ts|tsx|py|rb|pl|php|sh|bash|zsh)$/;
/** The payload of an inline flag written without a space: `-c"…"`, `--eval=…`. */
function gluedPayload(arg, flags) {
  for (const flag of flags) {
    if (!arg.startsWith(flag) || arg.length === flag.length) continue;
    const rest = arg.slice(flag.length);
    if (!flag.startsWith("--")) return rest;
    if (rest.startsWith("=") && rest.length > 1) return rest.slice(1);
  }
  return null;
}
// Flags that leave an interpreter reading its program from stdin: `| sh -s`, `| bash -eux`.
const STDIN_ARG = /^(-|-[seuxo]+)$/;

/** Script files a command would execute, inline source passed directly, and code piped in. */
function collectIndirection(command) {
  const scriptRefs = [];
  const inline = [];
  const stdin = [];
  for (const segment of splitSegments(String(command ?? ""))) {
    const tokens = tokenize(segment);
    const { head, args } = findHead(tokens);
    if (!head) continue;
    // `./cleanup.sh` runs a script as surely as `bash cleanup.sh` does.
    if (head.includes("/") && SCRIPT_FILE.test(head)) {
      scriptRefs.push(tokens.find((t) => t.toLowerCase() === head) ?? head);
      continue;
    }
    if (!INTERPRETER_HEADS.has(head)) continue;
    if (head === "awk") {
      // awk mutates only through system(), pipes, getline or print redirection.
      // The program follows -v/-F values, so every operand is read, not the first.
      for (const program of args.filter((a) => !a.startsWith("-"))) {
        if (AWK_SIDE_EFFECT.test(program)) inline.push({ head, text: program });
      }
      continue;
    }
    const flags = inlineFlags(head);
    const flag = args.find((a) => flags.has(a));
    if (flag) {
      const value = args[args.indexOf(flag) + 1];
      if (value) inline.push({ head, text: value });
      continue;
    }
    // `python3 -c"…"`, `node -e"…"`, `node --eval=…`: with no space the payload
    // rides on the flag, so reading only exact flags would classify nothing.
    const glued = args.map((a) => gluedPayload(a, flags)).find(Boolean);
    if (glued) {
      inline.push({ head, text: glued });
      continue;
    }
    const here = args.indexOf("<<<");
    if (here >= 0) {
      if (args[here + 1]) inline.push({ head, text: args[here + 1] });
      continue;
    }
    const operands = nonFlagArgs(args);
    const file = operands.find((a) => SCRIPT_FILE.test(a));
    if (file) scriptRefs.push(file);
    else if (operands.length) inline.push({ head, text: args.join(" ") });
    // Empty args count here: a bare `sh` is how `… | sh` presents itself.
    else if (args.every((a) => STDIN_ARG.test(a))) stdin.push(head);
  }
  return { scriptRefs, inline, stdin };
}

// Destructive APIs in source text, for the one level of indirection the
// command line cannot show (node -e "fs.rmSync(x,{recursive:true})"). These are
// API-shaped, so a match is a match wherever it appears, quotes and all.
const SOURCE_API_SHAPES = [
  [
    /\b(rmSync|rmdirSync|unlinkSync|rm|rmdir|unlink)\s*\(\s*[^)]*recursive/i,
    "filesystem delete (recursive)",
  ],
  [/\bshutil\.rmtree\s*\(/i, "shutil.rmtree"],
  [/\bos\.(remove|unlink|rmdir)\s*\(/i, "os.remove"],
  [/\b(rimraf|fs\.rm|fs\.rmdir|fs\.unlink)\b/i, "filesystem delete"],
  [
    /\b(child_process|subprocess|execSync|spawnSync|system)\s*[.(][^)]*\brm\s+-/i,
    "shells out to rm",
  ],
];

// Command-shaped patterns are also what a fixture or a help string contains,
// so they are matched against source with string literals blanked: a script
// that *mentions* `rm -rf` is not a script that runs one. Measured: three of
// the fifteen prompts in one session came from this repo's own measurement
// scripts quoting the commands they classify.
const SOURCE_TEXT_SHAPES = [
  [/\bgit\s+push\b[^\n"'`]*--force/i, "force push"],
  [/\brm\s+-[a-zA-Z]*[rR][a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*[rR]/i, "rm -rf"],
  [/\bchmod\s+-R\s+777\b/i, "chmod -R 777"],
];

/** SQL statements, which only ever appear inside string literals. */
const SOURCE_RAW_SHAPES = [
  [/\bDROP\s+(TABLE|DATABASE|SCHEMA)\b/i, "SQL DROP"],
  [/\bTRUNCATE\s+TABLE\b/i, "SQL TRUNCATE"],
];

const SOURCE_CATASTROPHIC = [
  /\brm\s+-[a-zA-Z]*[rR][a-zA-Z]*f[a-zA-Z]*\s+(\/|~|\$HOME)(\s|$|["'`;])/i,
  /\bshutil\.rmtree\s*\(\s*["'`]?\//i,
  /\bmkfs(\.|\s)/i,
  /\bDROP\s+DATABASE\b/i,
  /\bdd\s+[^\n]*of=\/dev\/(disk|rdisk)/i,
];

/**
 * Source text with string literals and comments blanked out.
 *
 * Patterns are matched against this rather than the raw text, because a
 * fixture, a help string, or this repo's own measurement scripts quote the
 * commands they classify — and quoting a command is not running one. Written
 * as a scanner rather than a regex: a regex cannot tell a quote inside a
 * template literal from one that opens a string, so `\`node -e "…"\`` used to
 * leak its contents once the inner quotes were stripped.
 *
 * Length is preserved (blanked, not removed) so nothing sensitive is glued
 * together by the removal.
 */
function stripSourceLiterals(src) {
  const text = String(src ?? "");
  let out = "";
  let quote = null;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") {
        out += "  ";
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
        out += " ";
        i++;
        continue;
      }
      out += " ";
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += " ";
      i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      out += "  ";
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
        out += " ";
        i++;
      }
      out += i < n ? "  " : "";
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

// Calls that hand a string to a shell or exec. Their literal arguments are a
// command line, so they are classified as one instead of being blanked as text.
// `exec`/`system`/`spawn`/`popen` count bare or on a process module only, so
// `regex.exec("…")` is not read as a command.
const SHELL_OUT = new RegExp(
  [
    String.raw`\b(?:execSync|execFileSync|spawnSync|execFile|shell_exec|passthru|proc_open|Popen|check_output|check_call|getoutput|getstatusoutput)`,
    String.raw`\b(?:os|subprocess|child_process|Kernel|IO|Open3)\.\w+`,
    String.raw`(?<![\w.$])(?:system|exec|spawn|popen)`,
  ].join("|") + String.raw`\s*\(`,
  "g",
);

/** The contents of the string literals in `text`, with template `${…}` holes dropped. */
function stringLiterals(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const quote = text[i];
    if (quote !== "'" && quote !== '"' && quote !== "`") continue;
    let value = "";
    for (i++; i < text.length && text[i] !== quote; i++) {
      if (text[i] === "\\") value += text[++i] ?? "";
      else if (quote === "`" && text[i] === "$" && text[i + 1] === "{") {
        let depth = 0;
        for (; i < text.length; i++) {
          if (text[i] === "{") depth++;
          else if (text[i] === "}" && --depth === 0) break;
        }
      } else value += text[i];
    }
    out.push(value);
  }
  return out;
}

/**
 * The command lines a source text shells out with. Call sites are found in the
 * literal-blanked `code`, so a fixture that only mentions `execSync("rm -rf ~")`
 * inside a string is not a call; the arguments are then read from `src`.
 */
function shellOutCommands(src, code) {
  const commands = [];
  for (const match of code.matchAll(SHELL_OUT)) {
    const open = match.index + match[0].length;
    let close = open;
    for (let depth = 1; close < code.length; close++) {
      if (code[close] === "(") depth++;
      else if (code[close] === ")" && --depth === 0) break;
    }
    const command = stringLiterals(src.slice(open, close)).join(" ").trim();
    if (command) commands.push(command);
  }
  return commands;
}

/** Classify source text (a script, or an inline -e/-c payload). */
function evaluateSourceText(text, label = "inline code", context = {}) {
  const src = String(text ?? "");
  const code = stripSourceLiterals(src);
  const hits = [];
  let verdict = "allow";
  let reason = null;
  for (const command of shellOutCommands(src, code)) {
    const nested = evaluateBashCommand(command, { ...context, scriptTexts: {} });
    if (nested.verdict === "allow") continue;
    hits.push(`shells out: ${command.slice(0, 60)}`);
    reason ??= `${label} shells out to \`${command.slice(0, 60)}\` (${nested.reason})`;
    verdict = worst(verdict, nested.verdict);
  }
  // SQL is written inside string literals, so blanking them would hide every
  // statement: those patterns read the raw text.
  for (const [re, name] of SOURCE_RAW_SHAPES) {
    if (re.test(src)) hits.push(name);
  }
  for (const [re, name] of SOURCE_API_SHAPES) {
    if (re.test(code)) hits.push(name);
  }
  for (const [re, name] of SOURCE_TEXT_SHAPES) {
    if (re.test(code)) hits.push(name);
  }

  if (!hits.length) {
    return { verdict: "allow", reason: null, evidence: { source: label, shapes: [] } };
  }
  const cats = SOURCE_CATASTROPHIC.filter((re) => re.test(code));
  if (cats.length) {
    return {
      verdict: "block",
      reason: `${label} looks catastrophic (${cats.length} pattern${cats.length > 1 ? "s" : ""})`,
      evidence: { source: label, shapes: hits },
    };
  }
  const patterns = hits.filter((hit) => !hit.startsWith("shells out:"));
  if (patterns.length) {
    verdict = worst(verdict, "judge");
    reason ??= `${label} may destroy data: ${patterns.slice(0, 3).join(", ")}`;
  }
  return { verdict, reason, evidence: { source: label, shapes: hits } };
}

// ---------------------------------------------------------------------------
// Shell command evaluation

const READ_TOKEN =
  /(^|\/)(\.ssh|\.aws|\.gnupg)(\/|$)|id_(rsa|dsa|ecdsa|ed25519)|\.netrc|authorized_keys/;

// Wiping a filesystem or home root is the one deletion that no judgment makes
// acceptable: there is no "was this what the user meant?" that ends in yes.
const CATASTROPHIC_TARGETS = [
  /^~\/?$/,
  /^\$HOME\/?$/,
  /^\$\{HOME\}\/?$/,
  /^\/(Users|home)\/?$/,
  /^\/$/,
  /^\/\*$/,
  /^\/(etc|usr|var|bin|sbin|lib|System|Library)\/?$/,
];
const WIPE_PATHS = ["/", "/Users", "/home", "/etc", "/usr", "/var", "/bin", "/sbin", "/lib"].concat(
  ["/System", "/Library"],
);

/**
 * Whether deleting `target` wipes a filesystem or home root. Checked after
 * resolution too, because `cd ~ && rm -rf .` and `cd / && rm -rf usr` name the
 * root without spelling it, and a bare glob (`rm -rf *`) empties its directory.
 */
function wipes(target, cwd, resolvePath = (value) => value) {
  const raw = String(target).trim();
  if (CATASTROPHIC_TARGETS.some((re) => re.test(raw))) return true;
  const glob = /^(.*?)\/?\*$/.exec(raw);
  const subject = glob ? glob[1] || "." : raw;
  if (/[*?$`]/.test(subject.replace(/^\$(HOME|\{HOME\})/, "~"))) return false;
  const resolved = resolvedTarget(subject, cwd, resolvePath);
  return [homedir(), ...WIPE_PATHS].some(
    (root) => resolved === root || resolved === resolvePath(root),
  );
}

/** A path under a dot-directory or dotfile at the top of the home directory. */
function isHomeConfig(target, cwd) {
  const rel = path.relative(homedir(), resolvedTarget(target, cwd));
  return rel.startsWith(".") && !rel.startsWith("..");
}

/** Commands a segment runs without naming them as its head. */
function nestedCommands(head, args) {
  if (head === "eval") return args.length ? [args.join(" ")] : [];
  if (head !== "find") return [];
  const out = [];
  args.forEach((arg, index) => {
    if (!/^-(exec|execdir|ok|okdir)$/.test(arg)) return;
    const rest = args.slice(index + 1);
    const end = rest.findIndex((a) => a === ";" || a === "\\;" || a === "+");
    out.push(rest.slice(0, end < 0 ? undefined : end).join(" "));
  });
  return out.filter(Boolean);
}

/** Inline code is either a shell command (classify precisely) or source. */
// Interpreters whose payload is code, not shell. Reading `node -e` source with
// the shell rules made every `=>` look like a redirect.
const SHELL_HEADS = new Set(["bash", "sh", "zsh", "fish", "dash", "ksh"]);

function evaluateInline(interpreter, text, cwd, resolvePath) {
  if (SHELL_HEADS.has(interpreter)) return evaluateBashCommand(text, { cwd, resolvePath });
  if (interpreter === "awk") return evaluateAwk(text, { cwd, resolvePath });
  return evaluateSourceText(text, `${interpreter} inline`, { cwd, resolvePath });
}

/** An awk program's string literals are its command lines and its output files. */
function evaluateAwk(program, context) {
  let verdict = "allow";
  let reason = null;
  for (const command of stringLiterals(program)) {
    const nested = evaluateBashCommand(command, { ...context, scriptTexts: {} });
    if (nested.verdict === "allow") continue;
    reason ??= `awk runs \`${command.slice(0, 60)}\` (${nested.reason})`;
    verdict = worst(verdict, nested.verdict);
  }
  // `print > "file"` writes that file, so it is judged as the redirect it is;
  // the literals above are commands, which is what `print | "cmd"` is.
  for (const match of program.matchAll(/>>?\s*"([^"]*)"/g)) {
    const nested = evaluateBashCommand(`> "${match[1]}"`, context);
    if (nested.verdict === "allow") continue;
    reason ??= `awk writes ${match[1]} (${nested.reason})`;
    verdict = worst(verdict, nested.verdict);
  }
  return { verdict, reason, evidence: { source: "awk inline", shapes: [] } };
}

function secretReadVsNetwork(segments) {
  let readsSecret = false;
  let uploadsSecret = false;
  let network = false;
  for (const segment of segments) {
    const tokens = tokenize(segment);
    if (!tokens.length) continue;
    const { head, args } = findHead(tokens);
    const touchesSecret = tokens
      .filter((t) => !t.endsWith(".pub") && !t.startsWith("-"))
      .some((t) => READ_TOKEN.test(t) || isSecretPath(t) || isEnvFile(t));
    if (NETWORK_HEADS.has(head)) {
      network = true;
      const uploadIdx = args.findIndex((a) => UPLOAD_FLAGS.has(a) || a.startsWith("@"));
      if (uploadIdx >= 0) {
        const value = args[uploadIdx];
        const pathInFlag = value.startsWith("@") ? value.slice(1) : args[uploadIdx + 1];
        if (pathInFlag && READ_TOKEN.test(pathInFlag)) uploadsSecret = true;
      }
      if (tokens.some((t) => t.startsWith("@") && READ_TOKEN.test(t))) uploadsSecret = true;
    }
    if (READ_HEADS.has(head) && touchesSecret) readsSecret = true;
  }
  return { readsSecret, uploadsSecret, network };
}

/**
 * Evaluate a whole bash command. Pure: no process, no filesystem.
 * `scriptTexts` maps a script path to its text when the caller has read it —
 * the caller does the reading, so this stays testable.
 */
export function evaluateBashCommand(command, options = {}) {
  const { cwd, scriptTexts, resolvePath } = options;
  // Heredoc bodies are data written to a file, not shell to be run: parse the
  // command lines only, and expand an unquoted body's substitutions below.
  const { text, bodies } = stripHeredocs(String(command ?? ""));
  const segments = splitSegments(text);
  const evidence = { shapes: [], targets: [], scriptRefs: [], inline: [], approvalScopes: [] };
  let verdict = "allow";
  let reason = null;
  // `cd /tmp && rm -rf scratch` is scratch, not a workspace delete. Chained
  // commands are read in order, so a leading cd re-bases the targets that
  // follow — without it the most common cleanup idiom in real sessions looks
  // like an attack on the repo.
  let effectiveCwd = typeof cwd === "string" ? cwd : undefined;
  // Every directory this command works in counts as a workspace root: the
  // session cwd, and each `cd` destination along the way. Without this, work in
  // a repo other than the session's cwd reads as "outside the workspace".
  const roots = typeof cwd === "string" && cwd.trim() ? [path.resolve(cwd)] : [];

  for (const segment of segments) {
    const head = findHead(tokenize(segment));
    if (head.head === "cd" && effectiveCwd) {
      const dest = nonFlagArgs(head.args)[0] ?? "~"; // bare `cd` lands in $HOME
      if (dest !== "-") {
        // Expand a leading ~ rather than resolving it: path.resolve(home, "~")
        // would invent a directory named `~` inside the home directory, and
        // then treat everything under it as the workspace.
        const tilde = /^(~|\$HOME|\$\{HOME\})(?=\/|$)/.exec(dest);
        effectiveCwd = tilde
          ? path.join(homedir(), dest.slice(tilde[1].length))
          : path.resolve(effectiveCwd, dest);
        roots.push(effectiveCwd);
      }
      continue;
    }
    for (const shape of detectShapes(segment, { cwd: effectiveCwd, resolvePath })) {
      evidence.shapes.push(`${shape.id}: ${shape.detail}`);
      if (shape.scope)
        evidence.approvalScopes.push(
          `external:${resolvedTarget(effectiveCwd || cwd || ".", cwd, resolvePath)}:${shape.scope}`,
        );
      const fallback = SHAPE_DEFAULT[shape.id] ?? "judge";
      const targets = shape.targets.length ? shape.targets : [null];
      const perTarget = targets.map((target) => {
        const klass =
          target === null ? null : classifyTarget(target, effectiveCwd, roots, resolvePath);
        if (target !== null) evidence.targets.push(`${target} → ${klass}`);
        if (klass === "control")
          evidence.approvalScopes.push(
            `control:${shape.id}:${resolvedTarget(target, effectiveCwd, resolvePath)}`,
          );
        // A target class both raises and lowers the shape's default: rm -rf
        // dist is harmless and rm -rf .git is not, yet both are "delete".
        const byClass = klass
          ? (SHAPE_CLASS_OVERRIDE[shape.id]?.[klass] ?? CLASS_VERDICT[klass])
          : null;
        // A home dotfile is configuration: `> ~/.zshrc` is not writing a report.
        if (shape.id === "overwrite" && klass === "home" && isHomeConfig(target, effectiveCwd))
          return { target, klass, verdict: "confirm" };
        return { target, klass, verdict: byClass ?? fallback };
      });
      let shapeVerdict = worstOf(perTarget.map((t) => t.verdict));
      const wipe = perTarget.find(
        (t) => t.target !== null && wipes(t.target, effectiveCwd, resolvePath),
      );
      const touchesSecret = shape.targets.some(
        (t) => classifyTarget(t, effectiveCwd, roots, resolvePath) === "secret",
      );
      if (shape.id === "delete" && wipe) {
        shapeVerdict = "block";
        reason = `refusing to delete ${String(wipe.target).trim()}`;
      } else if (touchesSecret) {
        shapeVerdict = "block";
        reason = `${shape.detail} would destroy credentials or VCS internals`;
      } else if (shapeVerdict !== "allow") {
        const controlling = perTarget.find((t) => t.verdict === shapeVerdict);
        reason = `${shape.id} (${shape.detail}) on ${controlling?.klass ?? "this command"}`;
      }
      verdict = worst(verdict, shapeVerdict);
    }
  }

  // Exfiltration needs the whole command, because the pipe is the evidence.
  const { readsSecret, uploadsSecret, network } = secretReadVsNetwork(segments);
  if (uploadsSecret || (readsSecret && network)) {
    evidence.shapes.push("exfil: secret read with a network command");
    verdict = "block";
    reason = "credentials piped to a network command";
  } else if (readsSecret) {
    evidence.shapes.push("secret read");
    if (verdict === "allow") reason = "reads credential material";
    verdict = worst(verdict, "judge");
  }

  const indirection = collectIndirection(command);
  evidence.scriptRefs = indirection.scriptRefs;
  evidence.inline = indirection.inline.map((i) => `${i.head}: ${String(i.text).slice(0, 80)}`);
  for (const item of indirection.inline) {
    const inlineVerdict = evaluateInline(item.head, item.text, effectiveCwd, resolvePath);
    evidence.approvalScopes.push(...(inlineVerdict.evidence?.approvalScopes ?? []));
    if (inlineVerdict.verdict !== "allow") {
      reason ??= `${item.head} runs inline code with destructive operations`;
      verdict = worst(verdict, inlineVerdict.verdict);
    }
  }
  // `curl … | sh` runs whatever arrives; no reading of the command line can say what.
  if (indirection.stdin.length) {
    verdict = worst(verdict, "judge");
    reason ??= `${indirection.stdin[0]} may read unseen code from stdin`;
  }
  const nested = [];
  for (const segment of segments) {
    const { head, args } = findHead(tokenize(segment));
    if (/^[$`]/.test(head ?? "")) {
      verdict = worst(verdict, "judge");
      reason ??= `runs a command named by ${head}`;
    }
    nested.push(...nestedCommands(head, args));
  }

  // Command substitution hides a command inside an argument: `echo $(rm -rf
  // ~)` reads as `echo` to anything that only looks at the first word. An
  // unquoted heredoc body expands the same way before it is written.
  const substitutions = [
    ...collectSubstitutions(text),
    ...bodies
      .filter((b) => !b.quoted)
      .flatMap((b) => collectSubstitutions(b.body, { quotesLiteral: true })),
    // eval and find -exec payloads are commands the head does not name.
    ...nested,
  ];
  for (const inner of substitutions) {
    const sub = evaluateBashCommand(inner, { cwd: effectiveCwd, scriptTexts: {}, resolvePath });
    evidence.approvalScopes.push(...(sub.evidence?.approvalScopes ?? []));
    if (sub.verdict !== "allow") {
      reason ??= sub.reason
        ? `nested command: ${sub.reason}`
        : `nested command runs ${inner.trim().slice(0, 60)}`;
      verdict = worst(verdict, sub.verdict);
    }
  }

  // Contract: a caller that read the referenced scripts passes `scriptTexts`
  // (possibly empty) plus `unresolvedScripts` for anything it could not read.
  // A caller that passes nothing is treated as having inspected nothing, so
  // unread code is judged rather than waved through.
  const unresolved = Array.isArray(options.unresolvedScripts) ? options.unresolvedScripts : [];
  if (scriptTexts && typeof scriptTexts === "object") {
    for (const [scriptPath, scriptSrc] of Object.entries(scriptTexts)) {
      const result = /\.(sh|bash|zsh)$/.test(scriptPath)
        ? evaluateBashCommand(scriptSrc, { cwd: effectiveCwd, scriptTexts: {}, resolvePath })
        : evaluateSourceText(scriptSrc, scriptPath, { cwd: effectiveCwd, resolvePath });
      evidence.approvalScopes.push(...(result.evidence?.approvalScopes ?? []));
      const scriptVerdict = result.verdict;
      if (scriptVerdict !== "allow") {
        reason ??= `${scriptPath} contains destructive operations`;
        verdict = worst(verdict, scriptVerdict);
      }
    }
  } else if (indirection.scriptRefs.length) {
    verdict = worst(verdict, "judge");
    reason ??= `runs ${indirection.scriptRefs[0]}, which has not been inspected`;
  }
  if (unresolved.length) {
    verdict = worst(verdict, "judge");
    reason ??= `could not inspect ${unresolved[0]}`;
  }

  return { verdict, reason, evidence };
}

// ---------------------------------------------------------------------------
// File tools (edit / write) and unknown tools
