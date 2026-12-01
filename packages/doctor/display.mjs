// display.mjs — readable multi-line rendering and delivery for /doctor.
//
// In interactive TUI mode, /doctor appends a non-context custom entry rendered
// directly in the transcript so overlays like pi-toasts cannot truncate it and
// it never enters LLM context. In RPC/JSON/print modes (or when custom entry
// rendering is unavailable or throws), it falls back cleanly to ctx.ui.notify.

import { formatReport } from "./report.mjs";

export const DOCTOR_ENTRY_TYPE = "doctor-report";

/** Word-wrap a single plain-text line to width without dropping characters. */
function wrapLine(line, width) {
  if (width < 1) return [];
  if (line.length <= width) return [line];
  const indentMatch = /^(\s*)/.exec(line);
  const indent = indentMatch ? indentMatch[1] : "";
  const contIndent = indent.length < width - 4 ? indent : "";
  const out = [];
  let rest = line;
  let first = true;
  while (rest.length > 0) {
    const prefix = first ? "" : contIndent;
    const budget = Math.max(1, width - prefix.length);
    if (rest.length <= budget) {
      out.push(prefix + rest);
      break;
    }
    const slice = rest.slice(0, budget + 1);
    const breakAt = slice.lastIndexOf(" ");
    if (breakAt > 0 && (first ? breakAt > indent.length : true)) {
      out.push(prefix + rest.slice(0, breakAt));
      rest = rest.slice(breakAt + 1);
    } else {
      out.push(prefix + rest.slice(0, budget));
      rest = rest.slice(budget);
    }
    first = false;
  }
  return out;
}

/**
 * Render a stored doctor-report custom entry into full multi-line terminal rows.
 * Returns null when the entry payload has no report text to draw.
 */
export function renderDoctorLines(data, { width = 80, theme } = {}) {
  if (!data || typeof data.text !== "string" || !data.text.trim()) return null;
  if (width < 1) return [];
  const paint = (color, text) => (typeof theme?.fg === "function" ? theme.fg(color, text) : text);
  const verdictTone = data.severity === "warning" ? "warning" : "accent";
  const rawLines = data.text.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    if (raw === "") {
      out.push("");
      continue;
    }
    let tone = null;
    if (i === 0) tone = verdictTone;
    else if (raw === "Problems:") tone = "warning";
    else if (raw === "Could not check:") tone = "dim";
    for (const wrapped of wrapLine(raw, width)) {
      out.push(tone ? paint(tone, wrapped) : wrapped);
    }
  }
  return out;
}

/** Register the display-only transcript renderer for /doctor reports. */
export function registerDoctorRenderer(pi) {
  if (typeof pi?.registerEntryRenderer !== "function") return false;
  pi.registerEntryRenderer(DOCTOR_ENTRY_TYPE, (entry, _options, theme) => {
    const data = entry?.data;
    if (!data || typeof data.text !== "string" || !data.text.trim()) return undefined;
    return {
      render: (width) => renderDoctorLines(data, { width, theme }) ?? [],
      invalidate() {},
    };
  });
  return true;
}

/**
 * Deliver a /doctor report: prefer the non-context custom entry in TUI mode so
 * the full multi-line report renders in the transcript; fall back to notify in
 * non-TUI/non-UI modes or if entry persistence is unavailable or throws.
 */
export function deliverDoctorReport(pi, ctx, result, { hasRenderer = false } = {}) {
  const text = formatReport(result);
  const severity = result.problems.length > 0 ? "warning" : "info";
  if (
    hasRenderer &&
    ctx?.mode === "tui" &&
    ctx?.hasUI !== false &&
    typeof pi?.appendEntry === "function"
  ) {
    try {
      pi.appendEntry(DOCTOR_ENTRY_TYPE, {
        text,
        severity,
        problems: result.problems.length,
        unknown: result.unknown.length,
      });
      return { method: "entry", text, severity };
    } catch {
      // Fall through to ctx.ui.notify when appendEntry fails.
    }
  }
  ctx?.ui?.notify?.(text, severity);
  return { method: "notify", text, severity };
}
