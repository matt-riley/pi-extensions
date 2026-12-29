// shell-parse.mjs — quote-aware shell text parsing, shared by the extensions
// that reason about commands before they run.
//
// Extracted verbatim from bash-policy.mjs (plan-mode's read-only guard) when
// the guardrail needed the same primitives for the opposite question: not
// "is this command provably read-only?" but "what could this command
// destroy?". Both consumers care about the same hard part — telling operator
// characters from literal ones — so they share one parser instead of two.
//
// Quote awareness matters: `grep "<div"` and `node -e 'a -> b'` contain > and
// < as data. A regex over raw text counts them as redirects and produces the
// false positives the guardrail exists to avoid.

const CHAIN_OPS = ["&&", "&", "||", "|", ";", "\n"];

// Split a command on chain operators that appear outside quotes.
export function splitSegments(input) {
  const parts = [];
  let segStart = 0;
  let i = 0;
  let quote = null;
  const n = input.length;
  while (i < n) {
    const ch = input[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    const op = CHAIN_OPS.find((o) => input.startsWith(o, i));
    if (op) {
      parts.push(input.slice(segStart, i));
      i += op.length;
      segStart = i;
      continue;
    }
    i++;
  }
  parts.push(input.slice(segStart));
  return parts;
}

/** The same segments, each with the operator that follows it ("" after the last). */
export function splitWithOperators(input) {
  let at = 0;
  return splitSegments(input).map((text) => {
    at += text.length;
    const operator = CHAIN_OPS.find((op) => input.startsWith(op, at)) ?? "";
    at += operator.length;
    return { text, operator };
  });
}

// Shell-like tokenizer: whitespace-split outside quotes, strip surrounding
// quotes, resolve backslash escapes.
export function tokenize(segment) {
  const tokens = [];
  let i = 0;
  const n = segment.length;
  while (i < n) {
    while (i < n && /\s/.test(segment[i])) i++;
    if (i >= n) break;
    let tok = "";
    let quote = null;
    while (i < n) {
      const ch = segment[i];
      if (quote) {
        if (quote === '"' && ch === "\\") {
          tok += segment[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (ch === quote) {
          quote = null;
          i++;
          continue;
        }
        tok += ch;
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        i++;
        continue;
      }
      if (/\s/.test(ch)) break;
      if (ch === "\\") {
        tok += segment[i + 1] ?? "";
        i += 2;
        continue;
      }
      tok += ch;
      i++;
    }
    tokens.push(tok);
  }
  return tokens;
}

// Any < or > outside quotes is a redirection operator (quoted ones are
// literal, e.g. grep "<div").
export function hasRedirectOutsideQuotes(segment) {
  let quote = null;
  let i = 0;
  const n = segment.length;
  while (i < n) {
    const ch = segment[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "<" || ch === ">") return true;
    i++;
  }
  return false;
}

// Output redirects outside quotes, with the operator kept: `>` truncates the
// target (destructive), `>>` appends (not). File-descriptor duplications
// (`2>&1`) have no path — so a target of null means "redirect, but not a file
// the caller can judge". Targets are unquoted via tokenize, so
// `> "my file.txt"` reports `my file.txt`.
export function redirectTargets(segment) {
  // Redirects inside a command substitution belong to the substitution, which
  // is classified separately — scanning them here desynchronises the quote
  // state (`"$(cmd 2>/dev/null)" = ""` is not a redirect into a weird path).
  const scannable = blankSpans(segment, substitutionSpans(segment));
  const out = [];
  let quote = null;
  let i = 0;
  const n = scannable.length;
  while (i < n) {
    const ch = scannable[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === ">") {
      const append = scannable[i + 1] === ">";
      const op = append ? ">>" : ">";
      const rest = segment.slice(i + op.length);
      // Trim shell punctuation glued to the path: `> /dev/null)` (a redirect
      // inside $( )) and `;` terminators are syntax, not part of the filename.
      const raw = (tokenize(rest)[0] ?? "").replace(/[);,]+$/, "");
      // `2>&1`, `>&2`, `>&-` and bare trailing `>` carry no path.
      const isFdDup = raw.startsWith("&") || raw === "" || raw === "-";
      out.push({ op, target: raw && !isFdDup ? raw : null });
      i += op.length;
      continue;
    }
    i++;
  }
  return out;
}

function blankSpans(text, spans) {
  if (!spans.length) return text;
  // Index by UTF-16 unit, the same offsets the span scanners report.
  const chars = text.split("");
  for (const [start, end] of spans) {
    for (let i = start; i < end && i < chars.length; i++) chars[i] = " ";
  }
  return chars.join("");
}

// Command substitution ($(…) or backticks) executes code. Single quotes
// suppress it; double quotes and unquoted positions do not.
export function hasCommandSubstitution(segment) {
  return collectSubstitutions(segment).length > 0;
}

/**
 * Split a command into the lines that are shell and the heredoc bodies that
 * are data.
 *
 * A heredoc body is not parsed as shell — `cat > x.js <<'EOF'` followed by
 * JavaScript full of `>` comparisons would otherwise read as a pile of output
 * redirects into whatever the right-hand side happens to look like. Bodies
 * are returned separately, because an *unquoted* heredoc still expands $()
 * before it is written, so it can carry a command even though it is not one.
 *
 *   { text: lines with bodies removed, bodies: [{ marker, quoted, body }] }
 */
export function stripHeredocs(input) {
  const lines = String(input ?? "").split("\n");
  const kept = [];
  const bodies = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    kept.push(line);
    for (const { dash, quoted, marker } of heredocOpeners(line)) {
      const body = [];
      i++;
      for (; i < lines.length; i++) {
        const candidate = dash ? lines[i].replace(/^\t+/, "") : lines[i];
        if (candidate.trim() === marker) break;
        body.push(lines[i]);
      }
      bodies.push({ marker, quoted, body: body.join("\n") });
    }
  }
  return { text: kept.join("\n"), bodies };
}

// Heredoc openers on one line, outside quotes. <<< is a here-string, not a
// heredoc. A delimiter quoted with ', " or a backslash makes the body quoted.
function heredocOpeners(line) {
  const openers = [];
  let quote = null;
  let i = 0;
  const n = line.length;
  while (i < n) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "<" && line[i + 1] === "<") {
      if (line[i + 2] === "<" || line[i - 1] === "<") {
        i += line[i + 2] === "<" ? 3 : 1;
        continue;
      }
      let j = i + 2;
      const dash = line[j] === "-";
      if (dash) j++;
      while (line[j] === " " || line[j] === "\t") j++;
      let quoted = false;
      let marker = "";
      const q = line[j];
      if (q === "'" || q === '"') {
        const close = line.indexOf(q, j + 1);
        if (close < 0) {
          i += 2;
          continue;
        }
        quoted = true;
        marker = line.slice(j + 1, close);
        j = close + 1;
      } else {
        if (q === "\\") {
          quoted = true;
          j++;
        }
        const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(line.slice(j));
        if (!m) {
          i += 2;
          continue;
        }
        marker = m[0];
        j += marker.length;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(marker)) openers.push({ dash, quoted, marker });
      i = j;
      continue;
    }
    i++;
  }
  return openers;
}

// The bodies of $() and backtick substitutions, quote-aware, outermost only.
// The guardrail evaluates these as commands of their own: `echo $(rm -rf ~)`
// is a delete with an audience, and a parser that stops at the first word
// would see only `echo`.
// quotesLiteral is for unquoted heredoc bodies, where quote characters are
// data: '$(rm -rf ~)' still runs the substitution there.
export function collectSubstitutions(segment, options) {
  return substitutionSpans(segment, options).map(
    ([start, end, inner]) => inner ?? segment.slice(start, end),
  );
}

/** [start, end, inner] for every $() and backtick body, quote-aware. */
function substitutionSpans(segment, { quotesLiteral = false } = {}) {
  const out = [];
  const n = segment.length;
  let quote = null;
  let i = 0;
  while (i < n) {
    const ch = segment[i];
    // A backslash is literal inside single quotes, so it must not swallow the
    // closing quote: in 'a\' the quote ends the string.
    if (ch === "\\" && quote !== "'") {
      i += 2;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (quote === null && ch === "'" && !quotesLiteral) {
      quote = "'";
      i++;
      continue;
    }
    if (ch === '"' && !quotesLiteral) {
      // Toggle: entering and leaving are both handled here (an apostrophe
      // inside double quotes, as in "don't", must not start a string).
      quote = quote === '"' ? null : '"';
      i++;
      continue;
    }

    if (ch === "`") {
      const end = endOfBacktick(segment, i);
      out.push([i, end ?? n, segment.slice(i + 1, end === null ? n : end - 1)]);
      if (end === null) break;
      i = end;
      continue;
    }
    if (ch === "$" && segment[i + 1] === "(") {
      const end = endOfDollarParen(segment, i);
      out.push([i, end ?? n, segment.slice(i + 2, end === null ? n : end - 1)]);
      i = end ?? n;
      continue;
    }
    i++;
  }
  return out;
}

// Index just past the backtick that closes the one at open, or null when
// there is none. A backslash escapes the next character, including a backtick.
function endOfBacktick(segment, open) {
  let j = open + 1;
  while (j < segment.length) {
    if (segment[j] === "\\") {
      j += 2;
      continue;
    }
    if (segment[j] === "`") return j + 1;
    j++;
  }
  return null;
}

// Index just past the ) that closes the $( at start, or null when there is
// none. Quotes count: a parenthesis inside quotes is literal, except that a
// nested substitution inside double quotes is still syntax. Parentheses in
// nested substitutions and backticks are skipped with them.
function endOfDollarParen(segment, start) {
  const n = segment.length;
  let depth = 1;
  let quote = null;
  let j = start + 2;
  while (j < n) {
    const c = segment[j];
    if (c === "\\" && quote !== "'") {
      j += 2;
      continue;
    }
    if (quote === "'") {
      if (c === "'") quote = null;
      j++;
      continue;
    }
    if (c === "`" && quote !== "'") {
      j = endOfBacktick(segment, j) ?? n;
      continue;
    }
    if (c === "$" && segment[j + 1] === "(" && quote !== "'") {
      const end = endOfDollarParen(segment, j);
      if (end === null) return null;
      j = end;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      j++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      j++;
      continue;
    }
    if (c === "(") depth++;
    if (c === ")") {
      depth--;
      if (depth === 0) return j + 1;
    }
    j++;
  }
  return null;
}

// Commands that run the rest of their arguments as a command: the flags that
// take a value, and the positionals before the command (timeout's duration).
const WRAPPERS = {
  builtin: { values: [] },
  caffeinate: { values: ["-t", "-w"] },
  command: { values: [] },
  env: { values: ["-u", "-C", "--unset", "--chdir"] },
  exec: { values: ["-a"] },
  nice: { values: ["-n", "--adjustment"] },
  nohup: { values: [] },
  stdbuf: { values: ["-i", "-o", "-e"] },
  time: { values: ["-o", "-f", "--output", "--format"] },
  timeout: { values: ["-s", "-k", "--signal", "--kill-after"], positionals: 1 },
  xargs: {
    values: ["-n", "-I", "-P", "-L", "-s", "-d", "-E", "-a"].concat(
      ["--max-args", "--max-procs", "--max-lines", "--max-chars", "--delimiter", "--arg-file"],
      ["--eof", "--replace"],
    ),
  },
};

// `/bin/rm` is rm. Only system directories: `./bin/ls` is a repo script.
const SYSTEM_BIN = /^\/(?:usr\/(?:local\/)?)?s?bin\/|^\/opt\/homebrew\/bin\//;

// Find the command head: skip leading env assignments (FOO=bar) and flags,
// and look through wrappers (`env rm`, `xargs rm`, `timeout 5 rm`) to the
// command that actually runs. `command -v rm` is a lookup, not a run.
export function findHead(tokens) {
  let list = tokens;
  let i = 0;
  outer: for (;;) {
    while (i < list.length) {
      const t = list[i];
      if ((t.includes("=") && !t.startsWith("=") && i < list.length - 1) || t.startsWith("-")) i++;
      else break;
    }
    const head = list[i]?.replace(SYSTEM_BIN, "").toLowerCase();
    const wrapper = Object.hasOwn(WRAPPERS, head ?? "") ? WRAPPERS[head] : null;
    if (!wrapper || (head === "command" && /^-[a-zA-Z]*[vV]/.test(list[i + 1] ?? "")))
      return { head, args: list.slice(i + 1) };
    i++;
    while (i < list.length && list[i].startsWith("-") && list[i] !== "-") {
      const flag = list[i];
      if (head === "env" && (flag === "-S" || flag.startsWith("--split-string"))) {
        // env -S splits one string into the command and its arguments.
        const inline = flag.includes("=");
        const value = inline ? flag.slice(flag.indexOf("=") + 1) : (list[i + 1] ?? "");
        list = [...tokenize(value), ...list.slice(i + (inline ? 1 : 2))];
        i = 0;
        continue outer;
      }
      i += wrapper.values.includes(flag) ? 2 : 1;
    }
    i += wrapper.positionals ?? 0;
  }
}
