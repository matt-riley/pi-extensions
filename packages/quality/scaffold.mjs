// Thin CLI wrapper; the scaffolding engine lives in shared/lint-scaffold.mjs.
import { pathToFileURL } from "node:url";

import { parseScaffoldArgs, scaffoldRule } from "../../shared/lint-scaffold.mjs";

export { parseScaffoldArgs, scaffoldRule };

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const written = scaffoldRule(parseScaffoldArgs(process.argv.slice(2)));
    console.log(written.files.join("\n"));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
