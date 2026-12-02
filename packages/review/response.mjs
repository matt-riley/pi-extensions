import { openUIBlock, openUIAssets } from "./comparison.mjs";

import { snapshotPrototypes } from "./prototypes.mjs";
import { architectureDiagram } from "./diagram.mjs";

export function responseSections(data, nonce, escape) {
  const sections = data.blocks.map((block, index) => {
    if (block.kind === "diagram") return architectureDiagram(block, escape, index);
    const components = [];
    const fallback = [];
    const heading = JSON.stringify(block.heading);
    components.push(`CardHeader(${heading})`);
    fallback.push(`<h2>${escape(block.heading)}</h2>`);
    if (block.kind === "chart") {
      components.push(
        `BarChart(${JSON.stringify(block.points.map((p) => p.label))}, [Series(${JSON.stringify(block.unit)}, ${JSON.stringify(block.points.map((p) => p.value))})])`,
      );
      components.push(`TextContent(${JSON.stringify(block.source)})`);
      fallback.push(
        "<ul>" +
          block.points
            .map((p) => `<li>${escape(p.label)}: ${p.value} ${escape(block.unit)}</li>`)
            .join("") +
          "</ul><p>" +
          escape(block.source) +
          "</p>",
      );
    } else if (block.kind === "table") {
      const cols = block.columns.map(
        (name, i) =>
          `Col(${JSON.stringify(name)}, ${JSON.stringify(block.rows.map((row) => row[i]))})`,
      );
      components.push(`Table([${cols.join(", ")}])`);
      const cells = (row, tag) => row.map((cell) => `<${tag}>${escape(cell)}</${tag}>`).join("");
      fallback.push(
        `<div style="overflow:auto"><table><thead><tr>${cells(block.columns, "th")}</tr></thead><tbody>${block.rows.map((row) => `<tr>${cells(row, "td")}</tr>`).join("")}</tbody></table></div>`,
      );
    } else {
      block.items.forEach((item, i) => {
        const text = block.kind === "steps" ? `${i + 1}. ${item}` : item;
        components.push(`TextContent(${JSON.stringify(text)})`);
        fallback.push(`<p>${escape(text)}</p>`);
      });
    }
    return openUIBlock(`root = Stack([${components.join(", ")}])`, escape, fallback.join(""));
  });
  const choices = (data.followups ?? []).map(
    (text, i) =>
      `<label><input required type="radio" name="id" value="${i + 1}"><span>${escape(text)}</span></label>`,
  );
  return (
    (data.blocks.some((block) => block.kind !== "diagram") ? openUIAssets(nonce) : "") +
    sections.join("") +
    (choices.length ? "<h2>Follow up</h2>" + choices.join("") : "")
  );
}

export function saveResponse(pi, data, cwd) {
  const error = (text) => ({ isError: true, content: [{ type: "text", text }] });
  if (!data.blocks.length && !data.prototypes?.length)
    return error("Supply at least one content block or prototype.");
  if (data.prototypes?.length && data.followups?.length)
    return error("Prototype selection already includes an optional note. Omit followups.");
  let saved = data;
  const lines = [data.title];
  if (data.prototypes) {
    try {
      saved = { ...data, prototypes: snapshotPrototypes(cwd, data.prototypes) };
    } catch (cause) {
      return error(cause.message);
    }
    lines.push(...saved.prototypes.map((p) => p.name + " — " + p.file));
  }
  for (const block of data.blocks) {
    lines.push(block.heading);
    if (block.kind === "chart")
      lines.push(
        ...block.points.map((p) => p.label + ": " + p.value + " " + block.unit),
        block.source,
      );
    else if (block.kind === "diagram")
      lines.push(...block.edges.map((e) => e.from + " → " + e.to + ": " + e.label));
    else if (block.kind === "table") {
      if (block.rows.some((row) => row.length !== block.columns.length)) {
        return {
          isError: true,
          content: [{ type: "text", text: "Each table row must have one cell per column." }],
        };
      }
      lines.push(block.columns.join(" | "), ...block.rows.map((row) => row.join(" | ")));
    } else {
      lines.push(...block.items);
    }
  }
  pi.appendEntry("interactive-response", saved);
  return { content: [{ type: "text", text: lines.join("\n") }] };
}
