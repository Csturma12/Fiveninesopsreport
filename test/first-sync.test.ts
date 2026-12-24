import assert from "node:assert/strict";
import test from "node:test";
import { store } from "../server/store";

test("waiting for the first load lasts until all of it has finished", async () => {
  const original = store.refreshFromSupabase;
  const channel = { on: () => channel, subscribe: () => channel };
  store.getSupabase = () => ({ channel: () => channel }) as never;
  let finish = () => {};
  store.refreshFromSupabase = () => new Promise<void>((resolve) => { finish = resolve; });
  try {
    const first = store.initSupabaseSyncAndRealtime();
    // The store counts as connected before the first load has filled everything in.
    store.supabaseConnected = true;
    let answered = 0;
    const waiting = store.waitForFirstSync().then(() => { answered++; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(answered, 0);
    finish();
    await Promise.all([first, waiting]);
    assert.equal(answered, 1);
  } finally {
    store.supabaseConnected = false;
    store.refreshFromSupabase = original;
    if (store.refreshTimer) clearInterval(store.refreshTimer);
  }
});
