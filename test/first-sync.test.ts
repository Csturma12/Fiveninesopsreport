import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import test, { after, before } from "node:test";
import express from "express";
import { requireLiveData } from "../server/live-data-gate";
import { store } from "../server/store";

const original = store.refreshFromSupabase;
const saved = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY };
let server: Server;
let base = "";

before(async () => {
  process.env.SUPABASE_URL = "http://127.0.0.1:9";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-placeholder";
  const app = express();
  app.use("/api", requireLiveData);
  app.use((_req, res) => { res.json({ ok: true }); });
  server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => {
  server.close();
  store.refreshFromSupabase = original;
  store.supabaseConnected = false;
  if (store.refreshTimer) clearInterval(store.refreshTimer);
  if (saved.url === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = saved.url;
  if (saved.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY; else process.env.SUPABASE_SERVICE_ROLE_KEY = saved.key;
});

const status = async (path: string) => (await fetch(`${base}${path}`)).status;

test("a failed load gives an error instead of sample data, and the next request tries again", async () => {
  store.refreshFromSupabase = async () => {};
  assert.equal(await status("/api/bootstrap"), 502);
  assert.equal(await status("/api/inbox"), 502);
  assert.equal(await status("/api/webhooks/tai/simulate"), 502);
  for (const path of ["pfd/loads", "gmail-panel/session", "webhooks/tai", "webhooks/tai/shipment", "webhooks/tai/invoice"]) {
    assert.equal(await status(`/api/${path}`), 200, path);
  }
  store.refreshFromSupabase = async () => { store.supabaseConnected = true; };
  assert.equal(await status("/api/bootstrap"), 200);
});

test("requests made during the first load wait until all of it has finished", async () => {
  const channel = { on: () => channel, subscribe: () => channel };
  store.getSupabase = () => ({ channel: () => channel }) as never;
  let finish = () => {};
  store.refreshFromSupabase = () => new Promise<void>((resolve) => { finish = resolve; });
  const first = store.initSupabaseSyncAndRealtime();
  // The store counts as connected before the first load has filled everything in.
  store.supabaseConnected = true;
  let answered = false;
  const request = status("/api/inbox").then((code) => { answered = true; return code; });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(answered, false);
  finish();
  await first;
  assert.equal(await request, 200);
});
