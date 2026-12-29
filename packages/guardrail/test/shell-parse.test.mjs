import { test } from "node:test";
import assert from "node:assert/strict";

import * as fc from "fast-check";

import {
  collectSubstitutions,
  findHead,
  hasCommandSubstitution,
  hasRedirectOutsideQuotes,
  redirectTargets,
  splitSegments,
  splitWithOperators,
  stripHeredocs,
  tokenize,
} from "../../../shared/shell-parse.mjs";

// ---------------------------------------------------------------------------
// Heredocs: bodies are data, not shell

test("stripHeredocs: keeps command lines, returns bodies", () => {
  const script = [
    "cat > /tmp/app.mjs <<'EOF'",
    "const bigger = a > b;",
    "const x = document.width > 0 ? 1 : 2;",
    "EOF",
    "node /tmp/app.mjs",
  ].join("\n");
  const { text, bodies } = stripHeredocs(script);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].quoted, true);
  assert.match(text, /cat > \/tmp\/app\.mjs/);
  assert.match(text, /node \/tmp\/app\.mjs/);
  assert.doesNotMatch(text, /bigger/);
  assert.match(bodies[0].body, /bigger/);
});

test("stripHeredocs: unquoted bodies are reported as unquoted, tabs allowed", () => {
  const script = ["cat <<-END > /tmp/x", "\tvalue $(date)", "\tEND", "echo done"].join("\n");
  const { text, bodies } = stripHeredocs(script);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].quoted, false);
  assert.doesNotMatch(text, /date/);
  assert.match(text, /echo done/);
});

test("stripHeredocs: nothing to strip leaves the text alone", () => {
  const { text, bodies } = stripHeredocs("git status && ls");
  assert.equal(text, "git status && ls");
  assert.deepEqual(bodies, []);
});

// ---------------------------------------------------------------------------
// Command substitution

test("collectSubstitutions: $() and backticks, including inside double quotes", () => {
  assert.deepEqual(collectSubstitutions("echo $(date)"), ["date"]);
  assert.deepEqual(collectSubstitutions("echo `date`"), ["date"]);
  assert.deepEqual(collectSubstitutions('echo "$(git rev-parse --short HEAD)"'), [
    "git rev-parse --short HEAD",
  ]);
  assert.deepEqual(collectSubstitutions("echo $(a $(b))"), ["a $(b)"]);
  assert.deepEqual(collectSubstitutions('echo "literal $(not this)"'), ["not this"]);
});

test("collectSubstitutions: single quotes suppress both forms", () => {
  assert.deepEqual(collectSubstitutions("echo '$(date)'"), []);
  assert.deepEqual(collectSubstitutions("echo '`date`'"), []);
});

test("collectSubstitutions: an apostrophe inside double quotes does not open a string", () => {
  // Regression: the scanner used to fall through without entering quote mode
  // on ", so \"don't\" left it believing a single-quoted string had started —
  // and every substitution after the apostrophe went unseen.
  assert.deepEqual(collectSubstitutions('echo "don\'t $(date)"'), ["date"]);
  assert.deepEqual(collectSubstitutions('git commit -m "doesn\'t matter" && echo $(whoami)'), [
    "whoami",
  ]);
  assert.deepEqual(collectSubstitutions("echo \"it's\" '$(not this)'"), []);
});

test("collectSubstitutions: a backslash inside single quotes does not hide a later substitution", () => {
  // Regression: the substitution scanner treated \ as an escape inside single
  // quotes, so the closing quote in 'a\' was skipped and everything after it
  // looked single-quoted. Found by the property tests below (shrunk
  // counterexample echo '.\' ; echo $(a), seed 20261229). In bash the quote
  // closes after the backslash and the substitution runs.
  assert.deepEqual(collectSubstitutions(String.raw`echo '.\' ; echo $(a)`), ["a"]);
  assert.deepEqual(collectSubstitutions("echo 'a\\' && echo " + BT + "whoami" + BT), ["whoami"]);
  // A doubled backslash inside single quotes is literal too.
  assert.deepEqual(collectSubstitutions(String.raw`echo 'a\\' ; echo $(b)`), ["b"]);
  // Outside single quotes a backslash still escapes: \$( is literal.
  assert.deepEqual(collectSubstitutions(String.raw`echo \$(not) "\$(nor)"`), []);
});

// ---------------------------------------------------------------------------
// Redirects: the false positives that matter

test("redirectTargets: quotes are literal, fd duplication has no path", () => {
  assert.deepEqual(redirectTargets("npm test > /tmp/out.txt"), [
    { op: ">", target: "/tmp/out.txt" },
  ]);
  assert.deepEqual(redirectTargets("npm test >> /tmp/out.txt"), [
    { op: ">>", target: "/tmp/out.txt" },
  ]);
  assert.deepEqual(redirectTargets('grep "<div" index.html'), []);
  assert.deepEqual(redirectTargets("node -e 'a -> b'"), []);
  assert.deepEqual(redirectTargets("cmd 2>&1"), [{ op: ">", target: null }]);
  assert.deepEqual(redirectTargets("cmd >&2"), [{ op: ">", target: null }]);
});

test("redirectTargets: a redirect inside a substitution belongs to the substitution", () => {
  // The real-world shape: a redirect inside $() inside quotes used to leak a
  // blob of text as the \"target\" and classify the whole command as a write
  // into a system path.
  const segment =
    'echo "$b: tip=$(git rev-parse --short $b) contains=$([ "$(git merge-base origin/main $b 2>/dev/null)" = "" ] && echo yes)"';
  assert.deepEqual(redirectTargets(segment), []);
});

test("redirectTargets: trailing shell punctuation is not part of the path", () => {
  assert.deepEqual(redirectTargets('curl -s -o /tmp/x -w "%{http_code}" url 2>/dev/null)'), [
    { op: ">", target: "/dev/null" },
  ]);
  assert.deepEqual(redirectTargets("time (node x.mjs > /dev/null)"), [
    { op: ">", target: "/dev/null" },
  ]);
});

// ---------------------------------------------------------------------------
// Still-working basics (bash-policy depends on these)

test("splitSegments and tokenize stay quote-aware", () => {
  assert.deepEqual(splitSegments("git status && rm -rf ~"), ["git status ", " rm -rf ~"]);
  assert.deepEqual(splitSegments('grep -E "a|b" file'), ['grep -E "a|b" file']);
  assert.deepEqual(tokenize(`sed -i '' 's|a|b|' file.txt`), [
    "sed",
    "-i",
    "",
    "s|a|b|",
    "file.txt",
  ]);
});

test("findHead skips env assignments and leading flags", () => {
  assert.deepEqual(findHead(tokenize("FOO=1 ls -la")), { head: "ls", args: ["-la"] });
  assert.deepEqual(findHead(tokenize("rm -rf x")), { head: "rm", args: ["-rf", "x"] });
});

// ---------------------------------------------------------------------------
// Properties (fast-check). Every run uses a fixed seed, so CI is deterministic;
// a failure prints the seed and path, and replaying them reproduces it:
//   await fc.assert(prop, { seed: <seed>, path: "<path>" })

const SEED = 20261229;
const RUNS = { seed: SEED, numRuns: 300 };
const BT = String.fromCharCode(96);

const word = fc.stringMatching(/^[A-Za-z0-9_./=-]{1,6}$/);
const chainOp = fc.constantFrom("&&", "&", "||", "|", ";", "\n");
// Text that may sit inside quotes: operators, redirects, spaces, substitutions.
const quotedBody = fc
  .array(
    fc.oneof(word, fc.constantFrom("&&", "|", ";", "&", ">", "<", " ", "$(x)", BT + "x" + BT)),
    { minLength: 0, maxLength: 4 },
  )
  .map((parts) => parts.join(""));

// A shell-like command: words, quoted words (single or double), operators.
const piece = fc.oneof(
  word.map((w) => ({ kind: "word", text: w })),
  fc
    .tuple(fc.constantFrom("'", '"'), quotedBody)
    .map(([q, body]) => ({ kind: "quoted", text: q + body + q })),
  chainOp.map((op) => ({ kind: "op", text: " " + op + " " })),
);
const command = fc.array(piece, { minLength: 0, maxLength: 8 });
const render = (pieces) => pieces.map((p) => p.text).join(" ");

test("property: splitWithOperators rebuilds the input and matches splitSegments", async () => {
  await fc.assert(
    fc.property(fc.oneof(command.map(render), fc.string({ maxLength: 40 })), (input) => {
      const parts = splitWithOperators(input);
      assert.equal(parts.map((p) => p.text + p.operator).join(""), input);
      assert.deepEqual(
        parts.map((p) => p.text),
        splitSegments(input),
      );
    }),
    RUNS,
  );
});

test("property: chain operators inside quotes never split a command", async () => {
  await fc.assert(
    fc.property(command, (pieces) => {
      const outerOps = pieces.filter((p) => p.kind === "op").length;
      assert.equal(splitSegments(render(pieces)).length, outerOps + 1);
    }),
    RUNS,
  );
});

test("property: splitting into segments and rejoining keeps the word tokens", async () => {
  // splitSegments drops the chain operators, so the tokens of the segments,
  // taken in order, are the command's words with the operators left out.
  // Plain words and single-quoted words survive tokenize unchanged.
  const safePiece = fc.oneof(
    word.map((w) => ({ kind: "word", text: w })),
    quotedBody
      .filter((b) => !b.includes("'"))
      .map((body) => ({ kind: "quoted", text: "'" + body + "'" })),
    chainOp.map((op) => ({ kind: "op", text: " " + op + " " })),
  );
  await fc.assert(
    fc.property(fc.array(safePiece, { minLength: 0, maxLength: 8 }), (pieces) => {
      const rejoined = splitSegments(render(pieces)).flatMap((segment) => tokenize(segment));
      const expected = pieces
        .filter((p) => p.kind !== "op")
        .map((p) => (p.kind === "quoted" ? p.text.slice(1, -1) : p.text));
      assert.deepEqual(rejoined, expected);
    }),
    RUNS,
  );
});

test("property: tokenize strips quotes and resolves escapes back to the word", async () => {
  const content = fc
    .array(fc.constantFrom(..."abcXYZ09 ./|;>&<$".split(""), "'", '"', "\\"), {
      minLength: 0,
      maxLength: 8,
    })
    .map((cs) => cs.join(""));
  const singleQuoted = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
  await fc.assert(
    fc.property(fc.array(content, { minLength: 1, maxLength: 5 }), (words) => {
      const line = words.map(singleQuoted).join(" ");
      assert.deepEqual(tokenize(line), words);
    }),
    RUNS,
  );
});

test("property: redirects inside quotes are literal, unquoted ones are found", async () => {
  await fc.assert(
    fc.property(
      word,
      fc.constantFrom("'", '"'),
      quotedBody,
      fc.constantFrom(">", ">>", "<", "2>"),
      word,
      (w, q, body, op, target) => {
        const quotedOnly = w + " " + q + body + q;
        assert.equal(hasRedirectOutsideQuotes(quotedOnly), false);
        assert.deepEqual(redirectTargets(quotedOnly), []);
        assert.equal(hasRedirectOutsideQuotes(quotedOnly + " " + op + " " + target), true);
      },
    ),
    RUNS,
  );
});

test("property: substitutions are seen unless single-quoted", async () => {
  const inner = fc.stringMatching(/^[a-z][a-z0-9 -]{0,8}$/);
  await fc.assert(
    fc.property(
      word,
      inner,
      fc.boolean(),
      fc.constantFrom("bare", "double", "single"),
      (w, body, backtick, where) => {
        const sub = backtick ? BT + body + BT : "$(" + body + ")";
        let placed = w + " " + sub;
        if (where === "double") placed = w + ' "' + sub + '"';
        if (where === "single") placed = w + " '" + sub + "'";
        const expected = where === "single" ? [] : [body];
        assert.deepEqual(collectSubstitutions(placed), expected);
        assert.equal(hasCommandSubstitution(placed), expected.length > 0);
      },
    ),
    RUNS,
  );
});

test("property: a backslash inside single quotes is literal, so the quote still closes", async () => {
  // In bash a backslash has no special meaning inside single quotes:
  //   echo 'a\' && echo $(echo RAN)   prints a\ and then RAN.
  await fc.assert(
    fc.property(
      word,
      word,
      fc.constantFrom(" ; ", " && ", " | "),
      fc.boolean(),
      (w, body, op, backtick) => {
        const sub = backtick ? BT + body + BT : "$(" + body + ")";
        const input = "echo '" + w + "\\'" + op + "echo " + sub;
        assert.deepEqual(collectSubstitutions(input), [body]);
      },
    ),
    RUNS,
  );
});

test("property: heredoc bodies are data and never stay in the shell text", async () => {
  const marker = fc.constantFrom("EOF", "END", "X_1");
  const bodyLine = fc
    .array(fc.oneof(word, fc.constantFrom(">", ">>", "$(rm x)", "a > b")), { maxLength: 4 })
    .map((p) => p.join(" "));
  await fc.assert(
    fc.property(
      word,
      marker,
      fc.boolean(),
      fc.boolean(),
      fc.array(bodyLine, { minLength: 0, maxLength: 4 }),
      fc.array(word, { maxLength: 2 }),
      (cmd, m, quoted, dash, rawBody, after) => {
        // A body line that is the marker would end the heredoc early.
        const body = rawBody.filter((l) => l.trim() !== m);
        const open = cmd + " <<" + (dash ? "-" : "") + (quoted ? "'" + m + "'" : m);
        const indent = dash ? "\t" : "";
        const lines = [open, ...body.map((l) => indent + l), indent + m, ...after];
        const result = stripHeredocs(lines.join("\n"));
        assert.equal(result.bodies.length, 1);
        assert.equal(result.bodies[0].marker, m);
        assert.equal(result.bodies[0].quoted, quoted);
        assert.equal(result.bodies[0].body, body.map((l) => indent + l).join("\n"));
        assert.equal(result.text, [open, ...after].join("\n"));
      },
    ),
    RUNS,
  );
});
