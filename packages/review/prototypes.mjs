import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

export function snapshotPrototypes(root, options) {
  const base = realpathSync(root);
  const seen = new Set();
  return options.map(({ name, file }) => {
    if (isAbsolute(file) || !/\.html?$/i.test(file))
      throw new Error("Use a workspace-relative HTML file: " + file);
    const absolute = realpathSync(resolve(base, file));
    const path = relative(base, absolute);
    if (path === ".." || path.startsWith(".." + sep) || isAbsolute(path))
      throw new Error("Preview outside workspace: " + file);
    if (seen.has(path)) throw new Error("Each prototype needs its own file: " + file);
    seen.add(path);
    const stat = statSync(absolute);
    if (!stat.isFile() || stat.size > 256 * 1024)
      throw new Error("Expected an HTML file under 256 KiB: " + file);
    const bytes = readFileSync(absolute);
    return {
      name,
      file: path,
      html: bytes.toString("utf8"),
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  });
}

export function gallery(options, path, escape) {
  return (
    options
      .map(({ name, file }, i) => {
        const number = i + 1;
        return `<article class="prototype" id="preview-${number}"><header><h2>${number}. ${escape(name)}</h2><a href="#preview-${number}" class="expand">Full size</a><a href="#choose" class="collapse">Back to gallery</a></header><iframe title="${escape(name)}" sandbox="allow-scripts" loading="lazy" src="${path}/prototype/${number}"></iframe><small>${escape(file)}</small><label><input required type="radio" name="id" value="${number}">Select ${escape(name)}</label></article>`;
      })
      .join("") +
    '<div id="choose"><label for="note">Optional note</label><textarea id="note" name="note" maxlength="1000" rows="2"></textarea></div>'
  );
}

export function selectionMessage(entry, selected, note) {
  return [
    `I selected prototype ${selected.id}, “${selected.name}”, for “${entry.data.title}”.`,
    `Artifact: ${selected.file} (SHA-256 ${selected.sha256}, response ${entry.id}).`,
    note && `My note: ${note}`,
    "Record this preference. Continue implementation only if I already requested it.",
  ]
    .filter(Boolean)
    .join("\n");
}
