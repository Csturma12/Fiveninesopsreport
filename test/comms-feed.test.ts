import assert from "node:assert/strict";
import test from "node:test";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  evaluateFeedHealth,
  fetchCommsFeed,
  gmailThreadIdFromUrl,
  normalizeGmailThreadId,
  type CommsFeedRow,
} from "../server/comms-feed";
import { store } from "../server/store";

const DEC = "1885229725753564920";
const HEX = BigInt(DEC).toString(16);

function row(patch: Partial<CommsFeedRow> = {}): CommsFeedRow {
  return {
    external_id: "1a29ae727b8c5ef8",
    thread_url: `https://mail.google.com/mail/?authuser=x#all/thread-f:${DEC}`,
    received_at: "2026-12-21T18:00:00+00:00",
    from_name: "Dana Shipper",
    from_address: "dana@example.com",
    subject: "Question about delivery",
    summary: "Preview text only",
    category: "tracking",
    priority: "normal",
    shipment_refs: [],
    shipments: null,
    ...patch,
  };
}

function fakeSupabase(rows: unknown, state: unknown, errors: { rows?: boolean; state?: boolean } = {}) {
  const chain = (data: unknown, error: boolean) => {
    const q: Record<string, unknown> = {};
    for (const m of ["select", "eq", "order", "limit", "in"]) q[m] = () => q;
    q.then = (ok: (v: unknown) => unknown) => ok({ data: error ? null : data, error: error ? { message: "boom" } : null });
    return q;
  };
  return {
    from: () => chain(rows, Boolean(errors.rows)),
    schema: () => ({ from: () => chain(state, Boolean(errors.state)) }),
  } as unknown as SupabaseClient;
}

async function withStore(run: () => Promise<void> | void) {
  const s = store as unknown as Record<string, unknown>;
  const keys = ["extensionEmails", "remoteInboxEmails", "commsEmails", "crucialEmails", "supabaseConnected", "gmailFeed", "dismissedEmailIds", "dismissedThreads"];
  const saved = Object.fromEntries(keys.map((k) => [k, s[k]]));
  Object.assign(s, {
    extensionEmails: [], remoteInboxEmails: [], commsEmails: [], crucialEmails: [],
    supabaseConnected: true, dismissedEmailIds: new Set(), dismissedThreads: new Map(),
  });
  try {
    await run();
  } finally {
    Object.assign(s, saved);
  }
}

test("Gmail thread ids normalize to one form", () => {
  assert.equal(normalizeGmailThreadId(`thread-f:${DEC}`), HEX);
  assert.equal(normalizeGmailThreadId(`#thread-f:${DEC}`), HEX);
  assert.equal(normalizeGmailThreadId(DEC), HEX);
  assert.equal(normalizeGmailThreadId(HEX.toUpperCase()), HEX);
  assert.equal(normalizeGmailThreadId("1885229725753564"), "1885229725753564"); // 16 digits is already hex
  assert.equal(gmailThreadIdFromUrl(row().thread_url), HEX);
  assert.equal(gmailThreadIdFromUrl("https://mail.google.com/mail/u/0/#all/1a28fbe762c58c04"), "1a28fbe762c58c04");
  assert.equal(normalizeGmailThreadId("thread-f:12345"), "3039");
  assert.equal(gmailThreadIdFromUrl("https://mail.google.com/mail/u/0/#label/freight/1a28fbe762c58c04"), "1a28fbe762c58c04");
  assert.equal(gmailThreadIdFromUrl(null), "");
});

test("feed health reports live, stalled and unknown", () => {
  const now = Date.parse("2026-12-22T12:00:00Z");
  const live = evaluateFeedHealth({ updated_at: "2026-12-22T11:30:00Z", watch_expiration: "2026-12-28T00:00:00Z" }, now);
  assert.equal(live.status, "live");
  const stale = evaluateFeedHealth({ updated_at: "2026-12-21T18:31:00Z", watch_expiration: "2026-12-28T00:00:00Z" }, now);
  assert.equal(stale.status, "stalled");
  assert.equal(stale.lastUpdateAt, "2026-12-21T18:31:00.000Z");
  const expired = evaluateFeedHealth({ updated_at: "2026-12-22T11:59:00Z", watch_expiration: "2026-12-22T01:00:00Z" }, now);
  assert.equal(expired.status, "stalled");
  assert.equal(evaluateFeedHealth(null, now).status, "unknown");
  // A batch import moves the "last saved" time but does not make a dead live feed look healthy.
  const batch = evaluateFeedHealth({ updated_at: "2026-12-21T18:31:00Z", watch_expiration: null }, now, "2026-12-22T11:50:00+00:00");
  assert.deepEqual([batch.status, batch.lastUpdateAt], ["stalled", "2026-12-22T11:50:00.000Z"]);
});

test("feed rows match loads, stay out of tender and mismatch counts, and drop hidden customers", async () => {
  await withStore(async () => {
    const load = store.shipments[0];
    const rows = [
      row({ shipments: { shipment_id: load.id, customer_name: load.customer } }),
      row({ external_id: "m2", thread_url: "", shipment_refs: [load.id], subject: "ref match" }),
      row({ external_id: "m3", thread_url: "", category: "quote_request", subject: "Need a rate" }),
      row({ external_id: "m4", thread_url: "", category: "other", subject: "Newsletter" }),
      row({ external_id: "m5", thread_url: "", shipments: { shipment_id: "9", customer_name: "Quality Sausage" } }),
    ];
    await store.syncCommsFeed(fakeSupabase(rows, [{ updated_at: new Date().toISOString(), watch_expiration: null }]));
    const items = store.getInboxItems();
    assert.equal(items.length, 4);
    assert.equal(items[0].loadId, load.id);
    assert.equal(items[0].source, "gmail_push");
    assert.equal(items[0].diffType, "general_email");
    assert.equal(items[1].loadId, load.id);
    assert.equal(items[2].diffType, "new_tender");
    assert.equal(items[3].diffType, "general_email");
    assert.equal(items[3].loadId, "NEW");
    assert.equal(store.gmailFeed.status, "live");
  });
});

test("a load number in the text matches, and a load of a hidden customer hides its mail", async () => {
  await withStore(async () => {
    const load = store.shipments.find((s) => /^\d{8,}$/.test(s.id))!;
    const mail = [row({ subject: `Update on ${load.id}` })];
    const customer = load.customer;
    try {
      await store.syncCommsFeed(fakeSupabase(mail, []));
      assert.equal(store.getInboxItems()[0].loadId, load.id);
      load.customer = "Quality Sausage";
      await store.syncCommsFeed(fakeSupabase(mail, []));
      assert.equal(store.getInboxItems().length, 0);
    } finally {
      load.customer = customer;
    }
  });
});

test("one row per thread, and the extension's full-body row wins", async () => {
  await withStore(async () => {
    store.ingestExtensionEmails([{ threadId: DEC, subject: "Question about delivery", from: "dana@example.com", bodyText: "Full body" }]);
    await store.syncCommsFeed(fakeSupabase([row(), row({ external_id: "older", received_at: "2026-12-20T00:00:00Z" })], []));
    const items = store.getInboxItems();
    assert.equal(items.length, 1);
    assert.equal(items[0].source, "extension");
  });
});

test("dismissing hides the thread until a newer message arrives", async () => {
  await withStore(async () => {
    const past = new Date(Date.now() - 3_600_000).toISOString();
    await store.syncCommsFeed(fakeSupabase([row({ received_at: past }), row({ external_id: "older", received_at: "2026-12-01T00:00:00Z" })], []));
    assert.equal(store.dismissEmail(store.getInboxItems()[0].id), true);
    assert.equal(store.getInboxItems().length, 0);
    await store.syncCommsFeed(fakeSupabase([row({ received_at: past })], []));
    assert.equal(store.getInboxItems().length, 0);
    const future = new Date(Date.now() + 60_000).toISOString();
    await store.syncCommsFeed(fakeSupabase([row({ external_id: "newer", received_at: future })], []));
    assert.equal(store.getInboxItems().length, 1);
  });
});

test("a failed read keeps the last good mail and marks the feed unknown", async () => {
  await withStore(async () => {
    await store.syncCommsFeed(fakeSupabase([row()], [{ updated_at: new Date().toISOString(), watch_expiration: null }]));
    await store.syncCommsFeed(fakeSupabase(null, null, { rows: true, state: true }));
    assert.equal(store.getInboxItems().length, 1);
    assert.equal(store.gmailFeed.status, "unknown");
    const out = await fetchCommsFeed(fakeSupabase([row()], null, { state: true }));
    assert.equal(out.rows?.length, 1);
    assert.equal(out.health.status, "unknown");
  });
});
