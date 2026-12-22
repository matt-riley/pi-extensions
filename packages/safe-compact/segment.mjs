// segment.mjs — turn pi messages into scoreable segments and line windows.
//
// Pure and deterministic: no model calls. Everything Jev later selects is a
// span produced here, so a selection can never invent a path or a line.

/**
 * Tokens without a tokenizer: a word costs one per six letters, a digit half,
 * any other symbol nine tenths. Measured against pi's own reported context
 * tokens over twelve real sessions, this lands a median 1.3x short of the real
 * count where the chars/4 it replaced ran 1.8x short and up to 7x on tool-heavy
 * spans. Both undercount, so what matters is the size of the error wherever an
 * estimate is held against a number pi measured in real tokens: the
 * keepRecentTokens budget, and MAX_HANDOFF_TOKENS.
 */
const TOKEN_PIECES = /[A-Za-z]+|\d+|[^\sA-Za-z\d]/g;

export function estimateTokens(text) {
  let tokens = 0;
  for (const [piece] of String(text ?? "").matchAll(TOKEN_PIECES)) {
    const first = piece.charCodeAt(0);
    if (first >= 48 && first <= 57) tokens += piece.length / 2; // 0-9
    else if ((first >= 65 && first <= 90) || (first >= 97 && first <= 122)) {
      tokens += 1 + Math.floor((piece.length - 1) / 6); // A-Z / a-z
    } else {
      tokens += 0.9; // punctuation, operators, CJK
    }
  }
  return Math.ceil(tokens);
}

function blockText(block) {
  if (typeof block === "string") return block;
  if (block?.type === "text") return block.text ?? "";
  if (block?.type === "toolCall") return `${block.name}(${JSON.stringify(block.arguments ?? {})})`;
  if (block?.type === "image") return "[image]";
  return ""; // thinking and unknown blocks never reach a summary
}

export function messageText(message) {
  if (message?.role === "bashExecution") return `$ ${message.command}\n${message.output ?? ""}`;
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.map(blockText).filter(Boolean).join("\n");
  return typeof message?.summary === "string" ? message.summary : "";
}

// Count injected context in the live token budget, but never summarize it as work.
export function segmentText(message) {
  if (message?.role === "custom" && message.customType === "lore" && message.display === false)
    return "";
  return messageText(message).trim();
}

// nestedCalls records what ran, not what the script printed. Only accept a
// direct pass-through of one successful read, never arbitrary JavaScript.
function codemodeRead(message, call) {
  const nested = message.nestedCalls;
  if (
    call.name !== "codemode" ||
    !call.id ||
    message.toolName !== "codemode" ||
    message.isError ||
    message.details?.fullOutputPath ||
    nested?.complete !== true ||
    nested.calls?.length !== 1
  )
    return;
  const read = nested.calls[0];
  const args = read?.arguments;
  if (
    read?.name !== "read" ||
    read.status !== "ok" ||
    typeof args?.path !== "string" ||
    !args.path.trim() ||
    (args.offset !== undefined && (!Number.isSafeInteger(args.offset) || args.offset < 1))
  )
    return;
  const code = call.arguments?.code;
  if (
    typeof code !== "string" ||
    (!/^return[ \t]+(?:await\s+)?tools\.read\(\s*\{[^()]*\}\s*\)\s*;?$/.test(code.trim()) &&
      !/^text\(\s*await\s+tools\.read\(\s*\{[^()]*\}\s*\)\s*\)\s*;?$/.test(code.trim()))
  )
    return;
  const content = message.content;
  if (!Array.isArray(content) || content.length !== 2) return;
  const [header, output] = content;
  if (
    header?.type !== "text" ||
    !/^Script completed\nWall time [\d.]+ seconds\nOutput:\n$/.test(header.text) ||
    output?.type !== "text" ||
    typeof output.text !== "string" ||
    /^(?:==> text \d+\/\d+ <==|<console_output>|Warning: truncated output)/m.test(output.text)
  )
    return;
  // Preserve leading blank lines for window offsets; Pi's continuation
  // notice and the script header are not lines in the file.
  const text = output.text
    .replace(
      /\n\n\[(?:\d+ more lines in file|Showing lines [^\n]+)\. Use offset=\d+ to continue\.\]$/,
      "",
    )
    .trimEnd();
  if (text) return { args, text };
}

/**
 * One segment per non-empty message. Tool results inherit the path and read
 * offset from the tool call that produced them, so a later pointer can name a
 * real file range.
 */
export function segmentMessages(messages) {
  const calls = new Map();
  const segments = [];
  for (const message of messages) {
    const pair = message?.role === "toolResult" ? calls.get(message.toolCallId) : undefined;
    const call = pair?.call;
    // Only the first result can complete a request, even if it is empty or failed.
    const request = pair?.request;
    if (pair) calls.set(message.toolCallId, null);
    const read = call && codemodeRead(message, call);
    const text = read?.text ?? segmentText(message);
    if (!text) continue;
    const args = call?.name === "codemode" ? (read?.args ?? {}) : (call?.arguments ?? {});
    const tools =
      message.role === "assistant" && Array.isArray(message.content)
        ? message.content.filter((block) => block?.type === "toolCall")
        : [];
    const segment = {
      id: `s${segments.length}`,
      role: message.role,
      callOnly:
        tools.length > 0 &&
        !message.content.some((block) => block?.type !== "toolCall" && blockText(block).trim()),
      text,
      tokens: estimateTokens(text),
      tool: read ? "read" : (message.toolName ?? call?.name),
      path: typeof args.path === "string" ? args.path : undefined,
      command: typeof args.command === "string" ? args.command : undefined,
      offset: Number.isInteger(args.offset) && args.offset > 0 ? args.offset : 1,
      isError: message.isError === true,
      // Names the message in the saved transcript, where it is stored as written.
      at: Number.isSafeInteger(message.timestamp) ? message.timestamp : undefined,
    };
    if (request && call.name === message.toolName) request.resultIndex = segments.length;
    segments.push(segment);
    for (const block of tools) {
      // A repeated ID may have late results: never attach them to a newer request.
      if (calls.has(block.id)) {
        calls.set(block.id, null);
        continue;
      }
      const standalone =
        segment.callOnly &&
        tools.length === 1 &&
        !segment.isError &&
        message.stopReason !== "error" &&
        message.stopReason !== "aborted" &&
        typeof block.id === "string" &&
        block.id.trim();
      calls.set(block.id, { call: block, request: standalone ? segment : undefined });
    }
  }
  return segments;
}

/** Sentence and line candidates for span selection. */
export function splitSpans(text, { min = 20, max = 40 } = {}) {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((span) => span.trim())
    .filter((span) => span.length >= min)
    .slice(0, max);
}
