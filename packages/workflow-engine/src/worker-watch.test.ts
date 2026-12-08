import assert from "node:assert/strict";
import test from "node:test";
import { runWorkerWatchLoop } from "./worker-watch.js";
import type { WorkerResult } from "./worker-types.js";

const empty = (): WorkerResult => ({ claimed: 0, completed: 0, failed: 0, providerFailures: [], providerIds: [], quarantinedProviderIds: [] });

test("watch worker replenishes an idle slot when another stage unlocks work", async () => {
  let stopped = false;
  let longRunning = true;
  let unlockedClaimed = false;
  let calls = 0;
  await runWorkerWatchLoop({
    limitPerTick: 2,
    intervalMs: 5,
    concurrency: 2,
    shouldStop: () => stopped,
    onTick: (result) => {
      assert.equal(result.claimed, 2);
      assert.equal(result.completed, 2);
      stopped = true;
    }
  }, async () => {
    calls += 1;
    if (calls === 1) {
      await new Promise((resolve) => setTimeout(resolve, 35));
      longRunning = false;
      return { ...empty(), claimed: 1, completed: 1 };
    }
    if (!longRunning && !unlockedClaimed) {
      unlockedClaimed = true;
      return { ...empty(), claimed: 1, completed: 1 };
    }
    return empty();
  });
  assert.equal(unlockedClaimed, true);
});

test("watch worker waits on the runtime event subscriber between idle ticks", async () => {
  let stopped = false;
  let waits = 0;
  await runWorkerWatchLoop({
    limitPerTick: 1,
    intervalMs: 2_000,
    shouldStop: () => stopped,
    onTick: () => undefined,
    waitForWake: async (timeoutMs) => {
      assert.equal(timeoutMs, 2_000);
      waits += 1;
      stopped = true;
      return "event";
    }
  }, async () => empty());
  assert.equal(waits, 1);
});

test("stopped worker publishes its final tick without starting an idle wait", async () => {
  let stopped = false, waits = 0, ticks = 0;
  await runWorkerWatchLoop({limitPerTick:1,intervalMs:60_000,shouldStop:()=>stopped,
    onTick:()=>{ticks++;stopped=true;},waitForWake:async()=>{waits++;}},async()=>empty());
  assert.equal(ticks,1);assert.equal(waits,0);
});

test("shutdown during provider recovery starts no further probe or tick", async () => {
  let stopped = false, ticks = 0, runs = 0, now = 10_000;
  const recovered:string[]=[];const originalNow=Date.now;Date.now=()=>now;
  try {
    await runWorkerWatchLoop({limitPerTick:1,intervalMs:1,providerIds:['alpha','beta'],providerRecoveryCooldownMs:1000,
      shouldStop:()=>stopped,onTick:()=>{ticks++;now+=1001;},waitForWake:async()=>undefined,
      recoverProvider:async id=>{recovered.push(id);stopped=true;return false;}
    },async()=>{runs++;return {...empty(),providerFailures:[{providerId:'alpha',kind:'provider_outage'},{providerId:'beta',kind:'provider_outage'}]};});
    assert.deepEqual(recovered,['alpha']);assert.equal(runs,1);assert.equal(ticks,1);
  } finally {Date.now=originalNow;}
});
