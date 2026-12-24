import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import type { CrucialEmailItem } from "../shared/tai-webhook-schema";
import { registerApiRoutes } from "../server/routes";
import { store } from "../server/store";

test("a Gmail preview only sends TAI the fields a person submitted", async () => {
  const load = store.shipments[0];
  const loadSnap = structuredClone(load);
  const savedEmails = store.crucialEmails;
  const calls: string[] = [];
  const app = express();
  app.use(express.json());
  registerApiRoutes(app, {
    bookingOptions: { billingWriteEnabled: true },
    helperOptions: {
      credential: "fixture-preview-tai-cred-3310",
      baseUrl: "https://tai.fixture.test",
      liveAllowed: true,
      writebackEnabled: true,
      supabaseClient: null,
      fetchImpl: (async (url: unknown, init?: RequestInit) => {
        calls.push(`${String(url)} ${String(init?.body ?? "")}`);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as typeof fetch,
    },
  });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/inbox/gmail-preview/apply`;
  const apply = (body: object) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    for (const diffType of ["general_email", "missing_pod"] as const) {
      Object.assign(load, structuredClone(loadSnap));
      store.crucialEmails = [{
        id: "gmail-preview", category: "diffs", source: "gmail_push", subject: "s", from: "a@example.com", received: "x",
        loadId: load.id, diffType, diffLabel: "", diffValue: "", ctaLabel: "", body: "preview",
        extractedPo: "WRONGPO-1", operationalNote: "WRONG NOTE",
        extractedFields: { customerPO: "WRONGPO-2", notes: "WRONG NOTE 2" },
      } as CrucialEmailItem];
      assert.equal((await apply({ po: "", operationalNote: " " })).status, 409);
      assert.equal(calls.length, 0);
      assert.equal((await apply({ operationalNote: "Reviewed note" })).status, 200);
      assert.equal(load.operationalNote, "Reviewed note");
      const rate = await apply({ sellRate: 1234 });
      assert.match(calls.join("\n"), /1234/, `rate not sent: HTTP ${rate.status}`);
      assert.doesNotMatch(calls.join("\n"), /WRONG/);
      assert.doesNotMatch(JSON.stringify(load), /WRONG/);
      calls.length = 0;
    }
  } finally {
    Object.assign(load, loadSnap);
    store.crucialEmails = savedEmails;
    await new Promise<void>((r) => server.close(() => r()));
  }
});
