import { test } from "node:test";
import assert from "node:assert/strict";
import {
  isClimbAwaitingRevert,
  isLoopActive,
  isReadOnlyMode,
  setClimbAwaitingRevert,
  setLoopActive,
  setReadOnlyMode,
} from "../mode-flags.mjs";

test("loop flags track independent active loops", () => {
  try {
    assert.equal(isLoopActive(), false);
    setLoopActive("until", true);
    assert.equal(isLoopActive(), true);
    setLoopActive("climb", true);
    setLoopActive("until", false);
    assert.equal(isLoopActive(), true);
    setLoopActive("climb", false);
    assert.equal(isLoopActive(), false);
  } finally {
    setLoopActive("until", false);
    setLoopActive("climb", false);
  }
});

test("climb awaiting revert and read-only mode toggle cleanly", () => {
  try {
    assert.equal(isClimbAwaitingRevert(), false);
    setClimbAwaitingRevert(true);
    assert.equal(isClimbAwaitingRevert(), true);
    setClimbAwaitingRevert(false);
    assert.equal(isClimbAwaitingRevert(), false);

    setReadOnlyMode(true);
    assert.equal(isReadOnlyMode(), true);
    setReadOnlyMode(false);
    assert.equal(isReadOnlyMode(), false);
  } finally {
    setClimbAwaitingRevert(false);
    setReadOnlyMode(false);
  }
});
