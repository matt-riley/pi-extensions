// mode-flags.mjs — tiny process-wide mode state shared across pi extensions.
//
// Multiple pi extensions load into the same Node process and can import this
// module by the same file path, so they share one copy of its module-level
// state (Node's module cache keys by resolved path). That makes this a cheap
// cross-extension coordination point: one extension sets a flag, another
// reads it, with no event bus or IPC needed.
//
// Process-wide mode flags shared across extensions:
// - readOnlyMode: plan-mode sets it while active so other extensions
//   (e.g. pi-subagents) can check whether the process is in read-only planning.
// - activeLoops: /until and /climb register themselves while running so
//   done-gate defers its settle nudge while an outer loop owns agent_before_settle.
// - climbAwaitingRevert: /climb sets it while waiting for the agent to revert a
//   rejected attempt so diagnosis-nudge does not deadlock the revert.

let readOnlyMode = false;
const activeLoops = new Set();
let climbAwaitingRevert = false;

export function setReadOnlyMode(on) {
  readOnlyMode = Boolean(on);
}

export function isReadOnlyMode() {
  return readOnlyMode;
}

export function setLoopActive(name, on) {
  if (on) activeLoops.add(String(name));
  else activeLoops.delete(String(name));
}

export function isLoopActive() {
  return activeLoops.size > 0;
}

export function setClimbAwaitingRevert(on) {
  climbAwaitingRevert = Boolean(on);
}

export function isClimbAwaitingRevert() {
  return climbAwaitingRevert;
}
