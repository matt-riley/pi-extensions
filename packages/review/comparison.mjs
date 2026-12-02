// The model chooses the layout. Only data literals enter the OpenUI program.
const bundle = "https://cdn.jsdelivr.net/npm/@openuidev/browser-bundle@0.2.4/dist";
export const comparisonScripts = bundle + "/openui-bundle.min.js";
export const comparisonStyles = bundle + "/openui-styles.css";

function comparisonProgram({ layout, options }) {
  const literal = JSON.stringify;
  if (layout === "table") {
    const columns = [
      ["Approach", "name"],
      ["Benefit", "benefit"],
      ["Trade-off", "cost"],
    ].map(
      ([label, key]) => `Col(${literal(label)}, ${literal(options.map((option) => option[key]))})`,
    );
    return `root = Stack([Table([${columns.join(", ")}])])`;
  }
  const cards = options.map(
    ({ name, benefit, cost }) =>
      `Card([CardHeader(${literal(name)}), TextContent(${literal(benefit)}), TextContent(${literal("Trade-off: " + cost)})])`,
  );
  return `root = Stack([${cards.join(", ")}])`;
}

export function comparisonSections(data, nonce, escape) {
  const choices = data.options.map(
    ({ name, benefit, cost }, i) =>
      `<article><label><input required type="radio" name="id" value="${i + 1}"><span>${escape(name)}</span></label><details><summary>Trade-offs</summary><p>${escape(benefit)}</p><p>${escape(cost)}</p></details></article>`,
  );
  return (
    openUIAssets(nonce) +
    openUIBlock(comparisonProgram(data), escape, "") +
    "<h2>Choose an approach</h2>" +
    choices.join("")
  );
}

export function openUIBlock(program, escape, fallback) {
  return `<div data-openui="${escape(program)}">${fallback}</div>`;
}

export function openUIAssets(nonce) {
  return `<link rel="stylesheet" referrerpolicy="no-referrer" href="${comparisonStyles}">
    <script defer src="${comparisonScripts}" referrerpolicy="no-referrer"></script>
    <script nonce="${nonce}">document.addEventListener("DOMContentLoaded", () => {
      if (!window.__OpenUI) return;
      const { React, createRoot, Renderer, openuiChatLibrary } = window.__OpenUI;
      for (const host of document.querySelectorAll("[data-openui]")) {
        createRoot(host).render(React.createElement(Renderer, { response: host.dataset.openui, library: openuiChatLibrary }));
      }
    });</script>`;
}
