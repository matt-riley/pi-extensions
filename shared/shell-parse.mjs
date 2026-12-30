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
  const comments = commentStarts(input);
  const parts = [];
  let segStart = 0;
  let i = 0;
  let quote = null;
  let inComment = false;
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
    if (inComment && ch !== "\n") {
      // A comment only makes quotes and backslashes literal. Operators still
      // split, so a wrongly detected comment cannot hide a later command.
      const op = CHAIN_OPS.find((o) => input.startsWith(o, i));
      if (op) {
        parts.push(input.slice(segStart, i));
        i += op.length;
        segStart = i;
        continue;
      }
      i++;
      continue;
    }
    if (ch === "\n") inComment = false;
    if (!quote && !inComment && comments[i]) {
      inComment = true;
      i++;
      continue;
    }
    // In $'...' a backslash escapes the next character, including a quote.
    if (isAnsiCStart(input, i)) {
      i = endOfAnsiC(input, i);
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
  const comments = commentStarts(segment);
  let quote = null;
  let inComment = false;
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
    if (inComment && ch !== "\n") {
      // A comment only makes quotes and backslashes literal. Redirects inside
      // it are still seen, so a wrongly detected comment cannot hide one.
      if (ch === "<" || ch === ">") return true;
      i++;
      continue;
    }
    if (ch === "\n") inComment = false;
    if (!quote && !inComment && comments[i]) {
      inComment = true;
      i++;
      continue;
    }
    // In $'...' a backslash escapes the next character, including a quote.
    if (isAnsiCStart(segment, i)) {
      i = endOfAnsiC(segment, i);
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
  const comments = commentStarts(segment);
  // Redirects inside a command substitution belong to the substitution, which
  // is classified separately — scanning them here desynchronises the quote
  // state (`"$(cmd 2>/dev/null)" = ""` is not a redirect into a weird path).
  const scannable = blankSpans(segment, substitutionSpans(segment));
  const out = [];
  let quote = null;
  let inComment = false;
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
    if (inComment && ch !== "\n") {
      // A comment only makes quotes and backslashes literal. Redirects inside
      // it are still seen, so a wrongly detected comment cannot hide one.
      if (ch !== ">") {
        i++;
        continue;
      }
    } else {
      if (ch === "\n") inComment = false;
      if (!quote && !inComment && comments[i]) {
        inComment = true;
        i++;
        continue;
      }
      // In $'...' a backslash escapes the next character, including a quote.
      if (ch === "$" && isAnsiCStart(segment, i)) {
        i = endOfAnsiC(scannable, i);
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
    for (let i = start; i < end && i < chars.length; i++) chars[i] = "x";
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
  const source = String(input ?? "");
  const lines = source.split("\n");
  const openersByLine = heredocOpenersByLine(source);
  const kept = [];
  const bodies = [];
  for (let i = 0; i < lines.length; i++) {
    kept.push(lines[i]);
    for (const { dash, quoted, marker } of openersByLine[i]) {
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

// Characters that end a heredoc delimiter word.
const WORD_BREAK = " \t\n;&|()<>";

// Operators after which a # certainly starts a comment. Not ) or }: the )
// that closes $(...), $((...)) or <(...) continues the word, and so does }.
const COMMENT_BREAK = ";&|<>(";

// True when the character at i is escaped by an odd run of backslashes.
function isEscaped(source, i) {
  let backslashes = 0;
  for (let k = i - 1; k >= 0 && source[k] === "\\"; k--) backslashes++;
  return backslashes % 2 === 1;
}

// Where a # certainly begins a comment. A guardrail should err towards seeing
// more, so anything uncertain is treated as part of a word:
// - only at the start, after an unescaped space, tab or newline, or after
//   ; & | < > ( — never right after ), }, a quote or a backtick;
// - an escaped space (a\ #) or a line continuation does not end a word;
// - never inside ${...}, where # is literal.
// Computed once per string so every scanner agrees.
function startsCommentWord(source, i) {
  if (i === 0) return true;
  const prev = source[i - 1];
  if (prev === " " || prev === "\t" || prev === "\n" || COMMENT_BREAK.includes(prev)) {
    return !isEscaped(source, i - 1);
  }
  return false;
}

function commentStarts(source) {
  const starts = new Uint8Array(source.length);
  const braces = parameterBraces(source);
  for (let i = 0; i < source.length; i++) {
    if (source[i] !== "#" || braces[i]) continue;
    if (startsCommentWord(source, i)) starts[i] = 1;
  }
  return starts;
}

// Marks characters inside ${...}, tracking quotes so a brace in a string does
// not open or close an expansion.
function parameterBraces(source) {
  const inside = new Uint8Array(source.length);
  const n = source.length;
  let depth = 0;
  let quote = null;
  let inComment = false;
  for (let i = 0; i < n; i++) {
    const ch = source[i];
    if (depth > 0) inside[i] = 1;
    if (inComment) {
      if (ch === "\n") inComment = false;
      continue;
    }
    if (depth === 0 && quote === null && ch === "#" && startsCommentWord(source, i)) {
      inComment = true;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      if (depth > 0 && i + 1 < n) inside[i + 1] = 1;
      i++;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "'" && quote === null) {
      quote = "'";
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
      continue;
    }
    if (ch === "$" && source[i + 1] === "{") {
      depth++;
      inside[i] = 1;
      inside[i + 1] = 1;
      i++;
      continue;
    }
    if (ch === "}" && depth > 0) depth--;
  }
  return inside;
}

// $'...' is ANSI-C quoting only when the $ is not the second of $$ (the PID)
// and is not escaped: in $$'\\' the quote is an ordinary single quote.
function isAnsiCStart(source, i) {
  if (source[i] !== "$" || source[i + 1] !== "'") return false;
  if (isEscaped(source, i)) return false;
  let dollars = 0;
  for (let k = i; k >= 0 && source[k] === "$"; k--) {
    // An escaped $ is literal, so it does not pair with the $ before the quote.
    if (isEscaped(source, k)) break;
    dollars++;
  }
  return dollars % 2 === 1;
}

// Index just past the )) that closes the $(( at start, or the end.
function endOfArithmetic(source, start) {
  let depth = 0;
  for (let j = start + 1; j < source.length; j++) {
    if (source[j] === "(") depth++;
    if (source[j] === ")") {
      depth--;
      if (depth === 0) return j + 1;
    }
  }
  return source.length;
}

// Index just past the ' that closes the $' at start, or the end. A backslash
// escapes the next character, including a quote.
function endOfAnsiC(source, start) {
  let j = start + 2;
  while (j < source.length) {
    if (source[j] === "\\") {
      j += 2;
      continue;
    }
    if (source[j] === "'") return j + 1;
    j++;
  }
  return source.length;
}

// Read a heredoc delimiter word at j, unquoting it. Any quoting (quotes,
// backslash, $'...') makes the body quoted. Returns null when there is none.
function readDelimiter(line, j) {
  let marker = "";
  let quoted = false;
  let saw = false;
  while (j < line.length) {
    const c = line[j];
    if (WORD_BREAK.includes(c)) break;
    saw = true;
    if (c === "$" && line[j + 1] === "'") {
      quoted = true;
      const end = endOfAnsiC(line, j);
      marker += line.slice(j + 2, Math.max(j + 2, end - 1)).replace(/\\(.)/g, "$1");
      j = end;
      continue;
    }
    if (c === "'" || c === '"') {
      quoted = true;
      let k = j + 1;
      while (k < line.length && line[k] !== c) {
        if (c === '"' && line[k] === "\\" && k + 1 < line.length) {
          marker += line[k + 1];
          k += 2;
          continue;
        }
        marker += line[k];
        k++;
      }
      j = k < line.length ? k + 1 : k;
      continue;
    }
    if (c === "\\") {
      quoted = true;
      if (j + 1 < line.length && line[j + 1] !== "\n") marker += line[j + 1];
      j += 2;
      continue;
    }
    marker += c;
    j++;
  }
  if (!saw || marker === "") return null;
  return { marker, quoted, end: j };
}

// Heredoc openers per line. Quote and substitution state carries across
// lines. An opener counts outside quotes, and inside a $(...) or backtick
// substitution even when that sits inside double quotes, because there shell
// syntax applies again. <<< is a here-string, $((1<<n)) is a shift, and a #
// comment runs to the end of the line: none of them opens a heredoc.
function heredocOpenersByLine(source) {
  const comments = commentStarts(source);
  const byLine = [[]];
  // Frames: { kind: "sq" | "dq" | "ansi" | "sub" | "bt", depth }
  const stack = [];
  const top = () => stack[stack.length - 1]?.kind ?? "normal";
  let line = 0;
  let i = 0;
  let skippingBodies = false;
  let pendingOpeners = null;
  let commentBackslashNewline = -1;
  // Move forward, counting every newline passed so line numbers stay aligned
  // with source.split("\n"), even when a skip crosses lines. After a line
  // that opens heredocs, the bodies are data: skip them without reading
  // quotes, so an apostrophe in a body cannot hide the next heredoc.
  const skipTo = (next) => {
    const stop = Math.min(next, n);
    for (let k = i; k < stop; k++) {
      if (source[k] !== "\n") continue;
      line++;
      byLine.push([]);
      if (skippingBodies) continue;
      const openers = pendingOpeners ?? byLine[line - 1];
      pendingOpeners = null;
      if (!openers.length) continue;
      // A line continuation keeps the next physical line on the opener line,
      // so the body starts after the continued line.
      const quotedNewline = top() === "sq" || top() === "dq" || top() === "ansi";
      const continued = quotedNewline || (isEscaped(source, k) && k !== commentBackslashNewline);
      if (continued) {
        // Record the opener on the last physical line of the continued line,
        // because stripHeredocs starts the body on the line after the opener.
        const previous = byLine[line - 1];
        const moved = openers.slice();
        for (const opener of openers) {
          const at = previous.indexOf(opener);
          if (at >= 0) previous.splice(at, 1);
        }
        byLine[line].push(...moved);
        pendingOpeners = byLine[line];
        continue;
      }
      skippingBodies = true;
      let at = k + 1;
      for (const { dash, marker } of openers) {
        while (at < n) {
          const nl = source.indexOf("\n", at);
          const end = nl < 0 ? n : nl;
          const candidate = dash
            ? source.slice(at, end).replace(/^\t+/, "")
            : source.slice(at, end);
          at = nl < 0 ? n : nl + 1;
          line++;
          byLine.push([]);
          if (candidate.trim() === marker) break;
        }
      }
      skippingBodies = false;
      i = at;
      return;
    }
    i = stop;
  };
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    const ctx = top();
    if (ctx === "sq") {
      if (ch === "'") stack.pop();
      skipTo(i + 1);
      continue;
    }
    if (ctx === "ansi") {
      if (ch === "\\") {
        skipTo(i + 2);
        continue;
      }
      if (ch === "'") stack.pop();
      skipTo(i + 1);
      continue;
    }
    if (ctx === "dq") {
      if (ch === "\\") {
        skipTo(i + 2);
        continue;
      }
      if (ch === '"') {
        stack.pop();
        skipTo(i + 1);
        continue;
      }
      if (ch === "$" && source[i + 1] === "(") {
        if (source[i + 2] === "(") {
          skipTo(endOfArithmetic(source, i));
          continue;
        }
        stack.push({ kind: "sub", depth: 1 });
        skipTo(i + 2);
        continue;
      }
      if (ch === "`") {
        stack.push({ kind: "bt" });
        skipTo(i + 1);
        continue;
      }
      skipTo(i + 1);
      continue;
    }
    // Shell syntax: normal, sub or bt.
    if (ch === "\\") {
      skipTo(i + 2);
      continue;
    }
    if (comments[i]) {
      // Inside backticks a comment ends at the closing backtick too.
      while (i < n && source[i] !== "\n" && !(top() === "bt" && source[i] === "`")) i++;
      // A backslash at the end of a comment is not a line continuation.
      if (source[i] === "\n" && source[i - 1] === "\\") commentBackslashNewline = i;
      continue;
    }
    if (isAnsiCStart(source, i)) {
      stack.push({ kind: "ansi" });
      skipTo(i + 2);
      continue;
    }
    if (ch === "'") {
      stack.push({ kind: "sq" });
      skipTo(i + 1);
      continue;
    }
    if (ch === '"') {
      stack.push({ kind: "dq" });
      skipTo(i + 1);
      continue;
    }
    if (ch === "$" && source[i + 1] === "(") {
      if (source[i + 2] === "(") {
        skipTo(endOfArithmetic(source, i));
        continue;
      }
      stack.push({ kind: "sub", depth: 1 });
      skipTo(i + 2);
      continue;
    }
    if (ch === "`") {
      if (ctx === "bt") stack.pop();
      else stack.push({ kind: "bt" });
      skipTo(i + 1);
      continue;
    }
    if (ctx === "sub" && ch === "(") stack[stack.length - 1].depth++;
    if (ctx === "sub" && ch === ")") {
      const frame = stack[stack.length - 1];
      frame.depth--;
      if (frame.depth === 0) stack.pop();
      skipTo(i + 1);
      continue;
    }
    // (( x = 1<<n )) is an arithmetic command; its << is a shift, not a heredoc.
    if (ch === "(" && source[i + 1] === "(" && source[i - 1] !== "$") {
      skipTo(endOfArithmetic(source, i - 1));
      continue;
    }
    if (ch === "<" && source[i + 1] === "<") {
      if (source[i + 2] === "<" || source[i - 1] === "<") {
        i += source[i + 2] === "<" ? 3 : 1;
        continue;
      }
      let j = i + 2;
      const dash = source[j] === "-";
      if (dash) j++;
      while (source[j] === " " || source[j] === "\t") j++;
      const lineEnd = source.indexOf("\n", j);
      const delimiter = readDelimiter(source.slice(j, lineEnd < 0 ? n : lineEnd), 0);
      if (!delimiter) {
        skipTo(i + 2);
        continue;
      }
      byLine[line].push({ dash, quoted: delimiter.quoted, marker: delimiter.marker });
      skipTo(j + delimiter.end);
      continue;
    }
    skipTo(i + 1);
  }
  return byLine;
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
  const comments = commentStarts(segment);
  const out = [];
  const n = segment.length;
  let quote = null;
  let inComment = false;
  let i = 0;
  while (i < n) {
    const ch = segment[i];
    if (inComment && ch !== "\n") {
      // A comment only makes quotes and backslashes literal. Substitutions
      // inside it are still collected.
    } else {
      if (ch === "\n") inComment = false;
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
      if (quote === null && !quotesLiteral && !inComment && comments[i]) {
        inComment = true;
        i++;
        continue;
      }
      // In $'...' a backslash escapes the next character, including a quote.
      if (quote === null && !quotesLiteral && isAnsiCStart(segment, i)) {
        i = endOfAnsiC(segment, i);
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
  const comments = commentStarts(segment);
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
    if (quote === null && comments[j]) {
      while (j < n && segment[j] !== "\n") j++;
      continue;
    }
    if (quote === null && isAnsiCStart(segment, j)) {
      j = endOfAnsiC(segment, j);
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
