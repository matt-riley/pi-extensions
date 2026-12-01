import { test } from "node:test";
import assert from "node:assert/strict";
import { enqueueDialog } from "../dialog-queue.mjs";

test("shared enqueueDialog serializes concurrent callers FIFO even after rejection", async () => {
  const order = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const p1 = enqueueDialog(async () => {
    order.push("start-1");
    await firstGate;
    order.push("end-1");
    throw new Error("dialog-1 cancelled");
  });
  const p2 = enqueueDialog(async () => {
    order.push("start-2");
    order.push("end-2");
    return "ok-2";
  });

  await Promise.resolve();
  assert.deepEqual(order, ["start-1"]);
  releaseFirst();

  await assert.rejects(p1, /dialog-1 cancelled/);
  assert.equal(await p2, "ok-2");
  assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);
});
