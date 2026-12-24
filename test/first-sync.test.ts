import assert from "node:assert/strict";
import test from "node:test";
import { store } from "../server/store";

test("requests made during the first load wait for it to finish", async () => {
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
    const second = store.initSupabaseSyncAndRealtime().then(() => { answered++; });
    const page = store.queryShipmentsPage().then(() => { answered++; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(answered, 0);
    store.supabaseConnected = false;
    finish();
    await Promise.all([first, second, page]);
    assert.equal(answered, 2);
  } finally {
    store.refreshFromSupabase = original;
    if (store.refreshTimer) clearInterval(store.refreshTimer);
  }
});
