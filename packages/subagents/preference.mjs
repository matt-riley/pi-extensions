// preference.mjs — the last `/subagents on` or `/subagents off`, kept across restarts.
//
// One small file in the agent directory, written only by that command. Missing,
// unreadable or odd content means off: nothing but the user's own command turns
// subagents on.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

const FILE = "subagents.json";

export function readPreference(agentDir) {
  try {
    return JSON.parse(readFileSync(path.join(agentDir, FILE), "utf8"))?.enabled === true;
  } catch {
    return false;
  }
}

/** Returns false when it could not be saved, so the command can say so. */
export function savePreference(agentDir, enabled) {
  const file = path.join(agentDir, FILE);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(temp, `${JSON.stringify({ enabled })}\n`);
    renameSync(temp, file);
    return true;
  } catch {
    return false;
  }
}
