// Top-right toast overlay: reroute extension ctx.ui.notify in TUI mode only.
import { positiveNumber } from "../../shared/env-flag.mjs";
import {
  createToastHistory,
  createToastQueue,
  createToastStack,
  exceedsToastBudget,
  formatToastHistory,
} from "./toast.mjs";

const WIDGET_KEY = "toasts:bridge";
const MIN_WIDTH = 30;
const MIN_HEIGHT = 8;

/** @param {Record<string, string | undefined>} env */
export function readToastSettings(env = process.env) {
  const num = (key, fallback) => positiveNumber(env[key], fallback);
  return {
    capture: env.PI_TOAST_CAPTURE !== "0",
    width: num("PI_TOAST_WIDTH", 44),
    maxVisible: Math.max(1, Math.floor(num("PI_TOAST_MAX_VISIBLE", 3))),
    maxChars: Math.max(1, Math.floor(num("PI_TOAST_MAX_CHARS", 140))),
    historyLimit: Math.max(1, Math.floor(num("PI_TOAST_HISTORY", 20))),
    timeout: {
      info: num("PI_TOAST_TIMEOUT_INFO", 4000),
      warning: num("PI_TOAST_TIMEOUT_WARNING", 6000),
      error: num("PI_TOAST_TIMEOUT_ERROR", 8000),
    },
  };
}

/** @param {import("./toast.mjs").Severity | undefined} severity */
export function timeoutMs(severity, settings) {
  if (severity === "error") return settings.timeout.error;
  if (severity === "warning") return settings.timeout.warning;
  return settings.timeout.info;
}

export function overlayVisible(w, h) {
  return w >= MIN_WIDTH && h >= MIN_HEIGHT;
}

/**
 * Wrap ctx.ui.notify: short single-line notices become toast cards; multi-line or
 * over-budget notices pass through to the original notify without silent truncation.
 * All captured notifications are recorded in the bounded history ring buffer.
 *
 * @param {{ show(text: string, severity?: import("./toast.mjs").Severity, ms?: number): void }} queue
 * @param {ReturnType<typeof readToastSettings>} settings
 * @param {{ original?: (title: string, level?: string) => void, history?: ReturnType<typeof createToastHistory>, piTui?: { visibleWidth: Function, truncateToWidth: Function }, maxLines?: number }} [opts]
 */
export function wrapNotify(queue, settings, opts = {}) {
  return (message, type) => {
    const text = String(message ?? "");
    const severity = type === "warning" || type === "error" ? type : "info";
    const passThrough = exceedsToastBudget(text, {
      width: settings.width,
      maxLines: opts.maxLines ?? 3,
      maxChars: settings.maxChars ?? 140,
      piTui: opts.piTui,
    });
    if (passThrough && typeof opts.original === "function") {
      opts.history?.record(text, severity, "passthrough");
      opts.original(message, type);
      return;
    }
    opts.history?.record(text, severity, "toast");
    queue.show(text, severity, timeoutMs(severity, settings));
  };
}

export function restoreNotify(ui, original, installed) {
  if (ui && installed && ui.notify === installed && original) ui.notify = original;
}

/**
 * @param {import("@earendil-works/pi-coding-agent").ExtensionAPI} pi
 * @param {{ visibleWidth: Function, truncateToWidth: Function }} piTui
 */
export function installToasts(pi, piTui) {
  /** @type {import("@earendil-works/pi-tui").TUI | undefined} */
  let tui;
  let stack;
  let queue;
  /** @type {import("@earendil-works/pi-tui").OverlayHandle | undefined} */
  let handle;
  /** @type {import("@earendil-works/pi-coding-agent").ExtensionUIContext | undefined} */
  let ui;
  /** @type {((title: string, level?: string) => void) | undefined} */
  let original;
  /** @type {((title: string, level?: string) => void) | undefined} */
  let installed;

  const settings = readToastSettings();
  const history = createToastHistory(settings.historyLimit);

  const overlayOptions = () => ({
    anchor: "top-right",
    width: settings.width,
    margin: { top: 1, right: 1 },
    nonCapturing: true,
    visible: overlayVisible,
  });

  const deliverDirect = (ctx, text, level = "info") => {
    const notify = ctx?.ui === ui && original ? original : ctx?.ui?.notify?.bind(ctx.ui);
    notify?.(text, level);
  };

  function teardown() {
    queue?.dispose();
    queue = undefined;
    handle?.hide();
    handle = undefined;
    restoreNotify(ui, original, installed);
    ui = installed = original = undefined;
    tui = stack = undefined;
  }

  pi.registerCommand("toasts", {
    description: "Show recent notification history, or dismiss/clear active toast cards",
    handler: async (args, ctx) => {
      const sub = (args ?? "").trim().toLowerCase();
      if (sub === "dismiss") {
        const dismissed = queue?.clear() ?? 0;
        const msg =
          dismissed === 0
            ? "No active toasts to dismiss."
            : `Dismissed ${dismissed} active toast${dismissed === 1 ? "" : "s"}.`;
        deliverDirect(ctx, msg, "info");
        return;
      }
      if (sub === "clear") {
        const dismissed = queue?.clear() ?? 0;
        const cleared = history.clear();
        const parts = [];
        if (cleared > 0) parts.push(`cleared ${cleared} notification${cleared === 1 ? "" : "s"}`);
        if (dismissed > 0)
          parts.push(`dismissed ${dismissed} active toast${dismissed === 1 ? "" : "s"}`);
        const msg =
          parts.length > 0
            ? `Toasts: ${parts.join(", ")}.`
            : "No active toasts or history to clear.";
        deliverDirect(ctx, msg, "info");
        return;
      }
      if (sub === "" || sub === "history" || sub === "list") {
        deliverDirect(ctx, formatToastHistory(history.list()), "info");
        return;
      }
      deliverDirect(ctx, "Usage: /toasts [dismiss|clear]", "warning");
    },
  });

  pi.on("session_start", (_event, ctx) => {
    teardown();
    if (ctx.mode !== "tui") return;

    ctx.ui.setWidget(WIDGET_KEY, (t) => {
      tui = t;
      return { render: () => [], invalidate() {} };
    });
    ctx.ui.setWidget(WIDGET_KEY, undefined);
    if (!tui) return;

    const theme = ctx.ui.theme;
    stack = createToastStack((token, text) => theme?.fg?.(token, text) ?? text, piTui);
    queue = createToastQueue(
      (toasts) => {
        if (!tui || !stack) return;
        stack.setToasts(toasts);
        if (toasts.length === 0) {
          handle?.hide();
          handle = undefined;
        } else if (!handle) {
          handle = tui.showOverlay(stack, overlayOptions());
        }
        tui.requestRender();
      },
      { maxVisible: settings.maxVisible },
    );

    if (settings.capture) {
      ui = ctx.ui;
      original = ctx.ui.notify?.bind(ctx.ui);
      installed = wrapNotify(queue, settings, { original, history, piTui });
      ctx.ui.notify = installed;
    }
  });

  pi.on("session_shutdown", () => {
    teardown();
    history.clear();
  });
}
