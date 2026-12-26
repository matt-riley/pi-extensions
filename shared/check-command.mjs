import {
  hasCommandSubstitution,
  splitSegments,
  splitWithOperators,
  tokenize,
} from "./shell-parse.mjs";

export const CMD_START = String.raw`^(?:[A-Z_][A-Z0-9_]*=\S*\s+)*(?:rtk\s+)?`;
// Listed options only. In `uv run --with pytest app.py` pytest is a package, not the command,
// and `--directory` would check another tree.
const UV_RUN = String.raw`uv\s+run(?:\s+(?:--(?:with|python|group|extra)(?:=|\s+)|-p\s+)[^\s-]\S*|\s+--(?:no-project|no-sync|no-dev|frozen|locked|isolated|offline|quiet|all-extras|all-groups))*`;
export const RUNNER = String.raw`(?:(?:npx|bunx|pnpm\s+exec|pnpm\s+dlx|${UV_RUN}|python3?\s+-m)\s+)?`;
const VERIFY_COMMANDS = [
  String.raw`(?:${UV_RUN}\s+)?(?:(?:bash|sh|node|python3?)\s+)?(?:\.\/)?\.pi\/verify\b`,
  String.raw`(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|check|lint|typecheck|verify)\b`,
  // A smoke script is a check, but `smoke:publish` and the like are not named here.
  String.raw`(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?smoke(?![:\w-])`,
  // A repo's own test, check, verify or smoke script.
  String.raw`(?:bash\s+|sh\s+)?(?:\.\/)?(?:scripts|bin)\/(?:test|check|verify|smoke|ci)[\w.-]*\.sh\b`,
  String.raw`node\s+--test\b`,
  String.raw`deno\s+(?:test|check|lint)\b`,
  String.raw`dotnet\s+test\b`,
  String.raw`mvn\s+(?:test|verify)\b`,
  String.raw`(?:\.\/)?gradlew?\s+(?:test|check)\b`,
  String.raw`(?:bundle\s+exec\s+)?rspec\b`,
  String.raw`${RUNNER}(?:phpunit|mocha|busted)\b`,
  String.raw`${RUNNER}playwright\s+test\b`,
  String.raw`go\s+(?:test|vet)\b`,
  String.raw`cargo\s+(?:test|check|clippy)\b`,
  String.raw`swift\s+test\b(?!\s+list\b|.*\s--skip-build\b)`,
  // Step names are the project's own; test and check are the usual ones.
  String.raw`zig\s+(?!.*\s(?:-l|--test-no-exec)(?:\s|$))(?:test\b|build\s+(?:[\w.-]\S*\s+)*(?:test|check)(?:-[\w-]+)?(?=\s|$))`,
  String.raw`make\s+(?:test|check|lint|verify)\b`,
  String.raw`${RUNNER}(?:pytest|vitest|jest|tsc|mypy|ruff|oxlint|eslint|golangci-lint)\b`,
  // Without --check, stylua rewrites the file. That is not a verification run.
  String.raw`${RUNNER}stylua\s+--check\b`,
  String.raw`${RUNNER}selene\b`,
].map((body) => new RegExp(CMD_START + body));

// Reading the tree between checks changes neither it nor what a zero exit means.
const PROBE =
  /^git (?:status(?: (?:-sb|-s|--short|--porcelain(?:=v[12])?))?|rev-parse(?: --short)? HEAD|branch --show-current|diff --(?:check|stat)(?: HEAD)?)$/;
// The tree's fingerprint, taken beside the checks in a batch.
const FINGERPRINT = /^git diff HEAD *\| *git hash-object --stdin$/;

/** True when a bash command runs the repo's checks (tests, typecheck, lint, .pi/verify). */
export function isVerifyCommand(command) {
  return verificationCommands(command).length > 0;
}

const SKIP =
  /^(?:#|(?:--help|--version|--dry-run|--collect-only|--listTests|--list|--if-present|-h)\b)/;

function isCheck(command) {
  return (
    !tokenize(command).some((token) => SKIP.test(token)) &&
    VERIFY_COMMANDS.some((pattern) => pattern.test(command))
  );
}

// What a check may be piped into: these keep some of its log. `tail -0` and `grep -q` do not.
const FILTER = /^(?:tail +(?:-n +|-)[1-9]\d*$|grep(?= )(?!.* (?:-\w*q|--quiet|--silent)))/;
const STRICT = /^set (-[eu]*o|-[eu]+) *(pipefail)?[ \t]*[;\n]/;

/**
 * The checks in a script that starts by setting `-e` or `pipefail`, or none.
 * Without `-e` only the last statement decides the exit status, and without
 * `pipefail` a pipe hides it.
 */
function strictChecks(text, [prefix, flags, pipefail]) {
  if (flags.endsWith("o") !== Boolean(pipefail)) return [];
  const statements = [[]];
  const script = text.slice(prefix.length).replace(REDIRECTS, "").trim().replace(/;$/, "");
  for (const { text: part, operator } of splitWithOperators(script)) {
    statements.at(-1).push(part.trim());
    if (operator === ";" || operator === "\n") statements.push([]);
    else if (operator && operator !== "|") return [];
  }
  if (statements.length > 1 && !flags.includes("e")) return [];
  const checks = [];
  for (const [command, ...filters] of statements) {
    if (PROBE.test(command) && !filters.length) continue;
    if (FINGERPRINT.test([command, ...filters].join(" | "))) continue;
    if (!isCheck(command)) return [];
    if (filters.length && !(pipefail && filters.every((filter) => FILTER.test(filter)))) return [];
    checks.push(command);
  }
  return checks;
}

const WORD = String.raw`(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|<>()"'\\]+)`;
const NEXT = String.raw`[ \t]*(?:&&|;|\n)\s*`;
const SET = /^set -[^\n;&|]*[;\n]\s*/;
const EXPORT = new RegExp(String.raw`^export(?:[ \t]+[A-Za-z_]\w*=${WORD}*)+${NEXT}`);
const CD = new RegExp(String.raw`^cd[ \t]+(${WORD})${NEXT}`);
// Anything the shell would still expand cannot be resolved here, apart from a leading home.
const EXPANDS = /[$*?[\]{}`]/;

/** Take the setup off the front of a script: `export`s, and at most one `cd`. */
function splitSetup(command) {
  const text = typeof command === "string" ? command.trim() : "";
  // Checked before anything is removed: `export X=$(...)` runs a command of its own.
  if (hasCommandSubstitution(text)) return { directory: null, command: text };
  let rest = text;
  let strict = "";
  let directory = null;
  for (;;) {
    const set = strict ? null : SET.exec(rest);
    const cd = directory === null ? CD.exec(rest) : null;
    const step = set ?? cd ?? EXPORT.exec(rest);
    if (!step) break;
    if (set) strict = set[0];
    if (cd && !set) {
      const [quote] = cd[1];
      const raw = tokenize(cd[1])[0] ?? "";
      const path = quote === "'" ? raw : raw.replace(/^\$(?:HOME\b|\{HOME\})/, "~");
      if (!path || path.startsWith("-") || EXPANDS.test(path)) break;
      // Quoted, `~` is a literal name.
      directory =
        path.startsWith("~") && raw.startsWith("~") && /["']/.test(quote) ? `./${path}` : path;
    }
    rest = rest.slice(step[0].length);
  }
  return { directory, command: strict + rest };
}

/**
 * Split a leading `cd` from the script it applies to. Only a caller that knows the
 * directory can say whether a check there counts, so `verificationCommands` refuses one.
 */
export function splitDirectory(command) {
  const { directory, command: rest } = splitSetup(command);
  return directory === null ? { directory, command } : { directory, command: rest };
}

/** Checks whose success follows from a zero exit status, or none if any part is unsafe. */
export function verificationCommands(command) {
  if (typeof command !== "string") return [];
  const { directory, command: text } = splitSetup(command);
  if (directory !== null || hasCommandSubstitution(text)) return [];
  const strict = STRICT.exec(text);
  if (strict) return strictChecks(text, strict);
  const shell = text.replace(REDIRECTS, "");
  const parts = splitSegments(shell);
  // Reconstruct to reject every unquoted separator except &&.
  if (parts.join("&&") !== shell) return [];
  const checks = parts.map((part) => part.trim()).filter((part) => !PROBE.test(part));
  return checks.every(isCheck) ? checks : [];
}

// Redirecting output does not change the exit status, so `npm run check 2>&1` is still one
// command. Only plain, unquoted redirects are taken out; a pipe or a chain still is not one.
const REDIRECTS =
  /[ \t](?:\d*>&\d+|&>>?[ \t]*[^\s|;&<>'"]+|\d*>>?[ \t]*[^\s|;&<>'"]+)(?=[\s|;]|$)/g;

export function standalone(command) {
  return (
    splitSegments(command.replace(REDIRECTS, "")).length === 1 && !hasCommandSubstitution(command)
  );
}
