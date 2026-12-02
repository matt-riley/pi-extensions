// Place components on separate rows and give every relationship its own connector lane.
export function architectureDiagram(block, escape, index) {
  const names = [...new Set(block.edges.flatMap((edge) => [edge.from, edge.to]))];
  const width = Math.max(180, ...names.map((name) => name.length * 9 + 24));
  const y = (name) => names.indexOf(name) * 52 + 27;
  const marker = "arrow-" + index;
  const nodes = names.map(
    (name) =>
      `<rect x="2" y="${y(name) - 17}" width="${width}" height="34" rx="4" fill="#25342d"/><text x="12" y="${y(name) + 5}" fill="#fff">${escape(name)}</text>`,
  );
  const edges = block.edges.map(({ from, to, label }, i) => {
    const start = y(from) - 7,
      end = y(to) + 7,
      lane = width + 36 + i * 18;
    return `<path d="M ${width + 2} ${start} H ${lane} V ${end} H ${width + 5}" fill="none" stroke="currentColor" marker-end="url(#${marker})"><title>${escape(label)}</title></path>`;
  });
  return `<section><h2>${escape(block.heading)}</h2><svg role="img" aria-label="${escape(block.heading)}" viewBox="0 0 ${width + 54 + edges.length * 18} ${names.length * 52}" style="width:100%;color:#a3d5b7"><defs><marker id="${marker}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10Z" fill="#a3d5b7"/></marker></defs>${nodes.join("")}${edges.join("")}</svg><ul>${block.edges.map((e) => `<li>${escape(e.from)} → ${escape(e.to)} · ${escape(e.label)}</li>`).join("")}</ul></section>`;
}
