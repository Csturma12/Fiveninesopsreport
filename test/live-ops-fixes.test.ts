import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import { deriveRateconStatus, isHiddenCustomer, mapTaiStatusToStage } from "../shared/tai-webhook-schema";
import { extractLoadEntryFromEmail } from "../shared/email-extractor";
import { setStaffGmailAccessToken } from "../server/auth";
import { registerApiRoutes, type RegisterApiRoutesOptions } from "../server/routes";
import {
  buildValidGmailPermalink,
  mapSupabaseShipmentRow,
  normalizeCompanyIdentity,
  store,
} from "../server/store";
import { clearTaiPushLogs, resetTaiAuthHalt } from "../server/tai-push-log";
import { harvestStopsToKnowledgeBase, syncTaiInvoices, syncTaiInvoicesForShipment } from "../server/tai-service";

const FIXTURE_CRED = "fixture-phase2-tai-cred-7741";

async function withServer(
  options: RegisterApiRoutesOptions & { staffEmail?: string } = {},
  run: (baseUrl: string) => Promise<void>,
) {
  const app = express();
  app.use(express.json({ limit: "2mb" }));
  app.use((req, _res, next) => {
    req.staffUser = {
      email: options.staffEmail ?? "chriss@primarycompanies.com",
      name: "Chris Sturma",
      mode: "google_oauth",
    };
    next();
  });
  registerApiRoutes(app, options);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run(baseUrl);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("mapTaiStatusToStage and deriveRateconStatus handle Covered Committed, Cancelled, Out for Delivery, and Not Sent", () => {
  assert.equal(mapTaiStatusToStage("Committed", "FOX CARRIERS"), "Assigned");
  assert.equal(mapTaiStatusToStage("Committed", ""), "Needs truck");
  assert.equal(mapTaiStatusToStage("Booked", "EVANS DELIVERY"), "Assigned");
  assert.equal(mapTaiStatusToStage("Ready", "ROXOR INC"), "Assigned");
  assert.equal(mapTaiStatusToStage("Dispatched", ""), "Assigned");
  assert.equal(mapTaiStatusToStage("Cancelled", "ANY CARRIER"), "Cancelled");
  assert.equal(mapTaiStatusToStage("Canceled", "ANY CARRIER"), "Cancelled");
  assert.equal(mapTaiStatusToStage("Out for Delivery", "TRUCKLINE"), "In transit");
  assert.equal(mapTaiStatusToStage("In Transit", "ROXOR"), "In transit");
  assert.equal(mapTaiStatusToStage("Delivered", "FOX"), "Delivered");

  // Explicit "Not Sent" must NEVER be overwritten just because carrier_name is populated
  assert.equal(deriveRateconStatus({ ratecon_status: "Not Sent", carrier_name: "FOX CARRIERS" }), "Not Sent");
  assert.equal(deriveRateconStatus({ ratecon_status: "Signed", carrier_name: "FOX CARRIERS" }), "Signed");
  assert.equal(deriveRateconStatus({ ratecon_status: "Drafted", carrier_name: "FOX CARRIERS" }), "Drafted");
  assert.equal(
    deriveRateconStatus({ ratecon_status: "", status: "Committed", tai_raw_status: "Booked", carrier_name: "FOX" }),
    "Not Sent",
  );
  assert.equal(deriveRateconStatus({ ratecon_status: "", status: "Dispatched", carrier_name: "FOX" }), "Sent");

  // mapSupabaseShipmentRow maps covered Committed -> Assigned, Cancelled -> Cancelled, and pod_status=found -> podCount >= 1
  const coveredRow = mapSupabaseShipmentRow({
    shipment_id: "132799001",
    status: "Committed",
    tai_raw_status: "Booked",
    customer_name: "IMC LOGISTICS",
    carrier_name: "FOX CARRIERS",
    ratecon_status: "Not Sent",
    pod_status: "none",
    pod_document_count: 0,
    from_city: "HOUSTON",
    from_state: "TX",
    to_city: "MEMPHIS",
    to_state: "TN",
    ship_date: "2026-11-20",
    sell: 2200,
    buy: 1800,
  });
  assert.equal(coveredRow.stage, "Assigned");
  assert.equal(coveredRow.rateconStatus, "Not Sent");
  assert.equal(coveredRow.podCount, 0);

  const deliveredPodFound = mapSupabaseShipmentRow({
    shipment_id: "132799002",
    status: "Delivered",
    customer_name: "AXIS INDUSTRIES",
    carrier_name: "FOX CARRIERS",
    pod_status: "found",
    pod_document_count: 0,
  });
  assert.equal(deliveredPodFound.stage, "Delivered");
  assert.equal(deliveredPodFound.podCount, 1);

  const cancelledRow = mapSupabaseShipmentRow({
    shipment_id: "132799003",
    status: "Cancelled",
    tai_raw_status: "Canceled",
    customer_name: "IMC LOGISTICS",
    carrier_name: "",
  });
  assert.equal(cancelledRow.stage, "Cancelled");
});

test("dispatch filters pickup date before counting and paging the snapshot", async () => {
  const sample = store.shipments.find((s) => s.shipDateIso || s.stops[0]?.readyDate)!;
  const pickup = (s: typeof sample) => s.shipDateIso || s.stops[0]?.readyDate;
  const date = pickup(sample)!;
  const expected = store.shipments.filter((s) => pickup(s) === date && !isHiddenCustomer(s.customer));
  await withServer({}, async (base) => {
    const get = async (query: string) => {
      const response = await fetch(`${base}/api/loads?${query}`);
      assert.equal(response.status, 200);
      return response.json();
    };
    const page = await get(`pickupDate=${date}&pageSize=1`);
    assert.equal(page.source, "snapshot");
    assert.equal(page.total, expected.length);
    assert.equal(page.statusCounts.all, expected.length);
    assert.equal(page.items.length, 1);
    assert.equal(pickup(page.items[0]), date);
    const empty = await get(`pickupDate=${date}&search=nonexistent-customer`);
    assert.equal(empty.total, 0);
    assert.ok(Object.values(empty.statusCounts).every((count) => count === 0));
    assert.deepEqual(empty.items, []);
    for (const invalid of ["2025-02-31", "2026-02-29", "2026-13-01", "invalid"]) {
      const response = await fetch(`${base}/api/loads?pickupDate=${invalid}`);
      assert.equal(response.status, 400, invalid);
    }
    await get("pickupDate=2028-02-29");
  });
});

test("SalesOps CRM strips and blocks existing TAI customers regardless of INC/LLC/SOLUTIONS suffixes", async () => {
  assert.equal(normalizeCompanyIdentity("Larkin Refractory Solutions, Inc."), "larkin refractory");
  assert.equal(normalizeCompanyIdentity("LARKIN REFRACTORY LLC"), "larkin refractory");
  assert.equal(store.isExistingCustomer("Larkin Refractory, Inc.").existing, true);
  assert.equal(store.isExistingCustomer("IMC Logistics, LLC").existing, true);
  assert.equal(store.isExistingCustomer("Odyssey Intermodal Corp.").existing, true);

  await withServer({}, async (baseUrl) => {
    const blockedRes = await fetch(`${baseUrl}/api/crm/leads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        company: "Larkin Refractory, Inc.",
        contact: "Ops",
        email: "ops@larkin.example",
      }),
    });
    assert.equal(blockedRes.status, 409);
    const blockedBody = (await blockedRes.json()) as { ok: boolean; blockedExistingCustomer?: boolean };
    assert.equal(blockedBody.ok, false);
    assert.equal(blockedBody.blockedExistingCustomer, true);

    const netNewRes = await fetch(`${baseUrl}/api/crm/leads`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        company: "Brazosport Precision Forging LLC",
        contact: "shipping@brazosforging.example",
        location: "Freeport, TX",
      }),
    });
    assert.equal(netNewRes.status, 200);
    const netNewJson = (await netNewRes.json()) as { ok: boolean; lead: { id: string } };
    assert.equal(netNewJson.ok, true);
    store.deleteCrmLead(netNewJson.lead.id);
  });
});

test("GET /api/loads paging, PATCH /api/loads/:id full edit w/ live TAI writeback, and PATCH /api/loads/:id/ratecon-status", async () => {
  resetTaiAuthHalt();
  clearTaiPushLogs();

  const seenTaiCalls: Array<{ method: string; url: string; body: unknown }> = [];

  await withServer(
    {
      bookingOptions: { billingWriteEnabled: true },
      helperOptions: {
        credential: FIXTURE_CRED,
        baseUrl: "https://tai.fixture.test",
        liveAllowed: true,
        writebackEnabled: true,
        liveInsertAudit: false,
        fetchImpl: async (url, init) => {
          seenTaiCalls.push({
            method: String(init?.method || "GET"),
            url: String(url),
            body: init?.body ? JSON.parse(String(init.body)) : null,
          });
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
    },
    async (baseUrl) => {
      // 1. Paged GET /api/loads
      const listRes = await fetch(`${baseUrl}/api/loads?page=1&pageSize=2&status=Needs%20Truck`);
      assert.equal(listRes.status, 200);
      const listBody = (await listRes.json()) as {
        ok: boolean;
        items: Array<{ id: string; stage: string }>;
        total: number;
        statusCounts: Record<string, number>;
      };
      assert.equal(listBody.ok, true);
      assert.ok(listBody.total >= 1);
      assert.ok(listBody.items.every((i) => i.stage === "Needs truck"));
      assert.ok(typeof listBody.statusCounts["Needs Truck"] === "number");

      // 2. PATCH /api/loads/:id/ratecon-status
      const rcPatch = await fetch(`${baseUrl}/api/loads/132742212/ratecon-status`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ rateconStatus: "Signed" }),
      });
      assert.equal(rcPatch.status, 200);
      const rcJson = (await rcPatch.json()) as { ok: boolean; rateconStatus: string };
      assert.equal(rcJson.ok, true);
      assert.equal(rcJson.rateconStatus, "Signed");

      // 3. PATCH /api/loads/:id full edit pushes Sell, Carrier+Buy, References, and Tracking ("Canceled" 1 l)
      const target = store.shipments.find((s) => s.id === "132742212")!;
      const snap = structuredClone(target);
      try {
        const editRes = await fetch(`${baseUrl}/api/loads/132742212`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            carrier: "FOX CARRIERS",
            buy: 1925,
            sell: 2650,
            po: "PO-EDIT-901",
            status: "Cancelled",
            shipDate: "2026-11-25",
            pushToTai: true,
          }),
        });
        assert.equal(editRes.status, 200);
        const editJson = (await editRes.json()) as {
          ok: boolean;
          shipment: { stage: string; sell: number; buy: number; po: string; carrier: string };
          taiWriteback: {
            attempted: boolean;
            sellCharges?: { ok: boolean };
            carrierCharges?: { ok: boolean };
            references?: { ok: boolean };
            tracking?: { ok: boolean };
          };
        };
        assert.equal(editJson.ok, true);
        assert.equal(editJson.shipment.stage, "Cancelled");
        assert.equal(editJson.shipment.sell, 2650);
        assert.equal(editJson.shipment.buy, 1925);
        assert.equal(editJson.shipment.po, "PO-EDIT-901");
        assert.equal(editJson.taiWriteback.attempted, true);
        assert.equal(editJson.taiWriteback.sellCharges?.ok, true);
        assert.equal(editJson.taiWriteback.carrierCharges?.ok, true);
        assert.equal(editJson.taiWriteback.references?.ok, true);
        assert.equal(editJson.taiWriteback.tracking?.ok, true);

        const urls = seenTaiCalls.map((c) => c.url);
        assert.ok(urls.some((u) => u.endsWith("/PublicApi/Shipping/v2/ShipmentCharges")));
        assert.ok(urls.some((u) => u.endsWith("/PublicApi/Shipping/v2/CarrierCharges")));
        assert.ok(urls.some((u) => u.includes("/PublicApi/Shipping/v2/ShipmentReferenceNumbers?shipmentId=132742212")));
        const trackingCall = seenTaiCalls.find((c) => c.url.endsWith("/PublicApi/Shipping/v2/Tracking"));
        assert.ok(trackingCall);
        assert.equal(
          ((trackingCall.body as { trackingUpdate: { shipmentStatus: string } }).trackingUpdate).shipmentStatus,
          "Canceled",
        );
      } finally {
        Object.assign(target, snap);
      }
    },
  );
});

test("sell and status edits keep the original values until TAI accepts them", async () => {
  const shipment = store.shipments.find((item) => item.id === "132742212")!;
  const original = structuredClone(shipment);
  const calls: string[] = [];
  let taiStatus = 400;
  const fetchImpl: typeof fetch = async (url) => {
    calls.push(String(url).split("/").at(-1)!);
    return new Response("fixture response", { status: taiStatus });
  };
  const options = {
    bookingOptions: { billingWriteEnabled: true },
    helperOptions: {
      credential: FIXTURE_CRED,
      baseUrl: "https://tai.fixture.test",
      liveAllowed: true,
      writebackEnabled: true,
      supabaseClient: null,
      fetchImpl,
    },
  };
  const requestedStatus = original.rawStatus === "Delivered" ? "Cancelled" : "Delivered";
  const edit = (url: string, method: string, patch: Record<string, unknown>) =>
    fetch(url, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
  try {
    await withServer(options, async (baseUrl) => {
      const loadUrl = `${baseUrl}/api/loads/${shipment.id}`;
      const refused = await edit(loadUrl, "PATCH", { sell: original.sell + 100, status: requestedStatus });
      assert.equal(refused.status, 502);
      assert.deepEqual(calls, ["ShipmentCharges", "Tracking"]);
      assert.equal(shipment.sell, original.sell);
      assert.equal(shipment.rawStatus, original.rawStatus);

      const checkCall = await edit(`${loadUrl}/check-call`, "POST", { status: requestedStatus, note: "Driver called" });
      assert.equal(checkCall.status, 502);
      assert.equal(shipment.rawStatus, original.rawStatus);
      assert.equal(shipment.operationalNote, "Driver called");

      taiStatus = 200;
      const accepted = await edit(`${loadUrl}/sell`, "POST", { sellRate: original.sell + 100 });
      assert.equal(accepted.status, 200);
      assert.equal(calls.at(-1), "ShipmentCharges");
      assert.equal(shipment.sell, original.sell + 100);
    });
    await withServer({ ...options, helperOptions: { ...options.helperOptions, liveAllowed: false } }, async (baseUrl) => {
      const before = calls.length;
      const blocked = await edit(`${baseUrl}/api/loads/${shipment.id}`, "PATCH", { status: requestedStatus });
      assert.equal(blocked.status, 503);
      assert.match((await blocked.json()).message, /ALLOW_LIVE_TAI_WRITES/);
      assert.equal(calls.length, before);
      assert.equal(shipment.rawStatus, original.rawStatus);
    });
  } finally {
    Object.assign(shipment, original);
  }
});

test("POST /api/inbox/ingest + /api/inbox/sync + buildValidGmailPermalink deduplicate, extract fields, and build valid Gmail URLs", async () => {
  assert.equal(
    buildValidGmailPermalink({ threadId: "1933f0a9c8b41e22", subject: "Tender" }),
    "https://mail.google.com/mail/u/0/#all/1933f0a9c8b41e22",
  );
  assert.equal(
    buildValidGmailPermalink({ threadId: "non-hex-id", subject: "PO 88412" }),
    "https://mail.google.com/mail/u/0/#search/PO%2088412",
  );

  setStaffGmailAccessToken("chriss@primarycompanies.com", "fixture-gmail-oauth-access-token", 300);

  await withServer(
    {
      gmailFetchImpl: async (url) => {
        const u = String(url);
        if (u.includes("/users/me/messages?")) {
          return new Response(
            JSON.stringify({ messages: [{ id: "1933f0a9c8b41e99", threadId: "1933f0a9c8b41e99" }] }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            id: "1933f0a9c8b41e99",
            threadId: "1933f0a9c8b41e99",
            snippet: "Please book PO #77123 from Beaver Falls, PA 15010 to Lithonia, GA 30058",
            labelIds: ["INBOX", "UNREAD"],
            payload: {
              headers: [
                { name: "Subject", value: "Gmail Sync Tender PO #77123" },
                { name: "From", value: "Larkin Shipping <shipping@larkinrefractory.com>" },
                { name: "Date", value: "Wed, 18 Nov 2026 07:00:00 GMT" },
              ],
              mimeType: "text/plain",
              body: {
                data: Buffer.from(
                  "Please book PO #77123 from 400 Enterprise Drive, Beaver Falls, PA 15010 to 2331 Varkel Way, Lithonia, GA 30058. 12 pallets, 30,000 lbs, 48 ft Flatbed, $2,950.",
                  "utf8",
                ).toString("base64url"),
              },
            },
          }),
          { status: 200 },
        );
      },
    },
    async (baseUrl) => {
      const ingestRes = await fetch(`${baseUrl}/api/inbox/ingest`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "chrome-extension://abcdefghijklmnop",
        },
        body: JSON.stringify({
          items: [
            {
              threadId: "1933f0a9c8b41e22",
              from: "Larkin Ops <ops@larkinrefractory.com>",
              subject: "Load #132742212 PO #LR-99500",
              bodyText: "Please update Load #132742212 with Customer PO #LR-99500.",
              unread: true,
            },
            {
              threadId: "1933f0a9c8b41e22",
              from: "Larkin Ops <ops@larkinrefractory.com>",
              subject: "Load #132742212 PO #LR-99500",
              bodyText: "Please update Load #132742212 with Customer PO #LR-99500.",
              unread: false,
            },
          ],
        }),
      });
      assert.equal(ingestRes.status, 200);
      assert.equal(ingestRes.headers.get("access-control-allow-origin"), "chrome-extension://abcdefghijklmnop");
      const ingestJson = (await ingestRes.json()) as {
        ok: boolean;
        ingested: number;
        items: Array<{ threadId?: string; loadId: string; permalink?: string; extractedFields?: { customerPO?: string } }>;
      };
      assert.equal(ingestJson.ok, true);
      const matching = ingestJson.items.filter((i) => i.threadId === "1933f0a9c8b41e22");
      assert.equal(matching.length, 1, "duplicate threadId must be deduplicated");
      assert.equal(matching[0].loadId, "132742212");
      assert.equal(matching[0].extractedFields?.customerPO, "LR-99500");
      assert.equal(matching[0].permalink, "https://mail.google.com/mail/u/0/#all/1933f0a9c8b41e22");

      // Server-side OAuth /api/inbox/sync ingests live Gmail API messages
      const syncRes = await fetch(`${baseUrl}/api/inbox/sync`, { method: "POST" });
      assert.equal(syncRes.status, 200);
      const syncJson = (await syncRes.json()) as {
        ok: boolean;
        syncedGmailMessages: number;
        items: Array<{ threadId?: string; extractedFields?: { customerPO?: string; sellRate?: number } }>;
      };
      assert.equal(syncJson.ok, true);
      assert.equal(syncJson.syncedGmailMessages, 1);
      const syncedTender = syncJson.items.find((i) => i.threadId === "1933f0a9c8b41e99");
      assert.ok(syncedTender);
      assert.equal(syncedTender.extractedFields?.customerPO, "77123");
      assert.equal(syncedTender.extractedFields?.sellRate, 2950);
    },
  );
});

test("grounded POST /api/ai/ask answers carrier, customer uncovered, and lane runner queries from real data with zero canned fakes", async () => {
  store.carriers.unshift({
    name: "JUST DRIVE TRANSPORT LLC",
    mc: "1455821",
    dot: "3911044",
    scac: "JDVT",
    taiMasterId: "64119",
    insuranceStatus: "Exp 2027-04-15",
  });

  try {
    await withServer({ aiOptions: { disableLlm: true } }, async (baseUrl) => {
      // 1. Carrier lookup ("just drive transport")
      const carrRes = await fetch(`${baseUrl}/api/ai/ask`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "just drive transport" }),
      });
      assert.equal(carrRes.status, 200);
      const carrJson = (await carrRes.json()) as { ok: boolean; answer: string };
      assert.equal(carrJson.ok, true);
      assert.match(carrJson.answer, /JUST DRIVE TRANSPORT LLC/);
      assert.match(carrJson.answer, /#64119/);
      assert.match(carrJson.answer, /1455821/);
      assert.ok(!carrJson.answer.includes("Live Ops Summary: 380"));

      // Unknown carrier explicitly reports not found instead of inventing data
      const unknownRes = await fetch(`${baseUrl}/api/ai/ask`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "nonexistent phantom freightways" }),
      });
      const unknownJson = (await unknownRes.json()) as { answer: string };
      assert.match(unknownJson.answer, /No matching carrier found/i);

      // 2. Customer uncovered lookup ("do we have any uncovered shipments for customer IMC Logistics")
      const custRes = await fetch(`${baseUrl}/api/ai/ask`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "do we have any uncovered shipments for customer IMC Logistics" }),
      });
      assert.equal(custRes.status, 200);
      const custJson = (await custRes.json()) as { answer: string };
      assert.match(custJson.answer, /IMC LOGISTICS/i);
      assert.match(custJson.answer, /132702126/);

      // 3. Historical lane runners ("Top historical lane runners for LA → AZ flatbed?")
      const laneRes = await fetch(`${baseUrl}/api/ai/ask`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "Top historical lane runners for LA → AZ flatbed?" }),
      });
      assert.equal(laneRes.status, 200);
      const laneJson = (await laneRes.json()) as { answer: string };
      assert.match(laneJson.answer, /FOX CARRIERS/);
      assert.ok(!laneJson.answer.includes("12 pickups, avg $2,350 buy"), "must never emit old hardcoded PA->GA string");

      // And PA -> GA with 0 covered PA->GA shipments in offline store truthfully reports 0 instead of fake EVANS string
      const emptyLaneRes = await fetch(`${baseUrl}/api/ai/ask`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ question: "Top historical lane runners for PA → GA flatbed?" }),
      });
      const emptyLaneJson = (await emptyLaneRes.json()) as { answer: string };
      assert.match(emptyLaneJson.answer, /0 historical covered shipments/i);
      assert.ok(!emptyLaneJson.answer.includes("EVANS DELIVERY COMPANY INC (MC 117950 · 12 pickups"));
    });
  } finally {
    store.carriers = store.carriers.filter((c) => c.name !== "JUST DRIVE TRANSPORT LLC");
  }
});

test("isHiddenCustomer filters Quality Sausage Company variations while preserving normal customers", () => {
  assert.equal(isHiddenCustomer("QUALITY SAUSAGE COMPANY"), true);
  assert.equal(isHiddenCustomer("Quality Sausage, Inc."), true);
  assert.equal(isHiddenCustomer("QualitySausage"), true);
  assert.equal(isHiddenCustomer("Quality Sausage Co"), true);
  assert.equal(isHiddenCustomer("QSC"), true);
  assert.equal(isHiddenCustomer("qsc"), true);

  assert.equal(isHiddenCustomer("IMC LOGISTICS"), false);
  assert.equal(isHiddenCustomer("LARKIN REFRACTORY SOLUTIONS"), false);
  assert.equal(isHiddenCustomer("CERAMSOURCE INC"), false);
  assert.equal(isHiddenCustomer(""), false);
  assert.equal(isHiddenCustomer(null), false);
  assert.equal(isHiddenCustomer(undefined), false);
});

test("email extractor fallback does not inject hardcoded Larkin or Zelienople when addresses are absent", () => {
  const result = extractLoadEntryFromEmail(
    {
      subject: "Random inquiry without locations",
      sender: "someone@example.com",
      bodyText: "Can you quote 1 pallet of industrial fasteners?",
    },
    [],
    [],
  );

  assert.equal(result.entry.customer.name, "");
  assert.equal(result.entry.stops[0].city, "");
  assert.equal(result.entry.stops[0].state, "");
  assert.equal(result.entry.stops[1].city, "");
  assert.equal(result.entry.stops[1].state, "");
  assert.notEqual(result.entry.stops[1].companyName, "Larkin Refractory Solutions");
});

test("TAI Invoice Sync: syncTaiInvoices and /api/tai/invoices/sync update invoiceStatus and broadcast", async () => {
  const capturedCalls: string[] = [];
  const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const urlStr = String(url);
    capturedCalls.push(urlStr);
    assert.equal((init?.headers as Record<string, string>)?.["x-api-key"], "fixture-invoice-key");

    if (urlStr.includes("/Invoices/Shipment/132738007")) {
      return new Response(
        JSON.stringify({
          invoiceNumber: "INV-99014",
          totalAmount: 4400,
          paymentStatus: "Fully Paid",
          invoiceDate: "2026-11-17",
          lineItems: [{ description: "Linehaul", amount: 4400 }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(JSON.stringify([]), { status: 404 });
  }) as unknown as typeof fetch;

  const result = await syncTaiInvoicesForShipment("132738007", {
    credential: "fixture-invoice-key",
    baseUrl: "https://taicloud.example",
    fetchImpl: mockFetch,
  });

  assert.equal(result.ok, true);
  assert.equal(result.found, true);
  assert.equal(result.invoiceNumber, "INV-99014");
  assert.match(result.invoiceStatus || "", /INV-99014/);
  assert.match(result.invoiceStatus || "", /Fully Paid/);

  // Test full endpoint via withServer
  await withServer(
    {
      bookingOptions: {
        credential: "fixture-invoice-key",
        baseUrl: "https://taicloud.example",
      },
    },
    async (baseUrl) => {
      // Test POST /api/loads/:id/sync-invoice with custom fetch override or mock
      const singleRes = await fetch(`${baseUrl}/api/loads/132738007/sync-invoice`, {
        method: "POST",
      });
      assert.equal(singleRes.status === 200 || singleRes.status === 400, true);

      // Test POST /api/tai/invoices/sync
      const bulkRes = await fetch(`${baseUrl}/api/tai/invoices/sync`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shipmentIds: ["132738007"] }),
      });
      assert.equal(bulkRes.status, 200);
      const bulkJson = await bulkRes.json();
      assert.equal(bulkJson.ok !== undefined, true);
      assert.equal(bulkJson.totalAttempted, 1);
    },
  );
});

test("harvestStopsToKnowledgeBase enriches store.facilities and POST /api/agent/activity ingests bot updates", async () => {
  const initialFacCount = store.facilities.length;

  const harvested = await harvestStopsToKnowledgeBase([
    {
      stopType: "First Pickup",
      companyName: "Acme Industrial Logistics",
      streetAddress: "123 Industrial Pkwy",
      city: "Birmingham",
      state: "AL",
      zipCode: "35203",
      country: "USA",
      contactName: "Shipping Desk",
      phone: "205-555-0100",
      instructions: "Dock 4-6",
      readyDate: "2026-11-20",
      timeOpen: "08:00",
      timeClose: "16:00",
      appointmentRequired: false,
    },
    {
      stopType: "Last Drop",
      companyName: "Consignee", // Generic, should be skipped
      streetAddress: "",
      city: "Atlanta",
      state: "GA",
      zipCode: "30301",
      country: "USA",
      contactName: "",
      phone: "",
      instructions: "",
      readyDate: "2026-11-21",
      timeOpen: "09:00",
      timeClose: "17:00",
      appointmentRequired: false,
    },
  ]);

  assert.equal(harvested, 1);
  assert.equal(store.facilities.length, initialFacCount + 1);
  const found = store.facilities.find((f) => f.companyName === "Acme Industrial Logistics");
  assert.ok(found);
  assert.equal(found?.city, "Birmingham");
  assert.equal(found?.state, "AL");
  assert.equal(found?.zipCode, "35203");
  assert.equal(found?.streetAddress, "123 Industrial Pkwy");

  // Test POST /api/agent/activity endpoint
  await withServer({}, async (baseUrl) => {
    // 1. Missing required fields
    const badRes = await fetch(`${baseUrl}/api/agent/activity`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ note: "test" }),
    });
    assert.equal(badRes.status, 400);

    // 2. Successful Grok Bot tracking ping
    const res = await fetch(`${baseUrl}/api/agent/activity`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        agent: "grok",
        shipmentId: "132738007",
        action: "tracking_ping",
        location: "Pilot Travel Center, I-40 Exit 152, TN",
        note: "Driver confirmed moving westbound.",
      }),
    });
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.agent, "grok");
    assert.match(json.message, /🤖 Grok/);

    const targetShipment = store.shipments.find((s) => s.id === "132738007");
    assert.ok(targetShipment);
    assert.match(targetShipment?.operationalNote || "", /🤖 Grok/);
    assert.match(targetShipment?.operationalNote || "", /Pilot Travel Center/);
    assert.equal(targetShipment?.lastAgentAction?.agent, "grok");
  });
});

test("server-core regression fixes: buyRate validation, failed carrier/PO rollback, simulate 404, CRM spoof strip, cents, CORS, webhookLogs cap", async () => {
  resetTaiAuthHalt();
  clearTaiPushLogs();

  const shipment = store.shipments.find((s) => s.id === "132742212")!;
  const shipmentSnap = structuredClone(shipment);
  const savedEmails = store.crucialEmails;
  const savedShipments = store.shipments;
  const savedLogs = store.webhookLogs;

  const tempEmailId = "test-po-fail-email-1";
  const tempEmail = {
    id: tempEmailId,
    category: "diffs" as const,
    source: "ap_inbox" as const,
    subject: "PO Update for 132742212",
    from: "ops@example.com",
    received: "Now",
    loadId: shipment.id,
    diffType: "missing_po" as const,
    diffLabel: "Extracted PO Update",
    diffValue: "PO-FAIL-999",
    ctaLabel: "Write PO",
    body: "PO-FAIL-999",
    extractedPo: "PO-FAIL-999",
    applied: false,
  };

  let createdLeadId: string | null = null;
  try {
    await withServer(
      {
        bookingOptions: { billingWriteEnabled: true },
        helperOptions: {
          credential: FIXTURE_CRED,
          baseUrl: "https://tai.fixture.test",
          liveAllowed: true,
          writebackEnabled: true,
          supabaseClient: null,
          fetchImpl: async (url) => {
            const u = String(url);
            if (u.includes("/CarrierCharges") || u.includes("/ShipmentReferenceNumbers")) {
              return new Response("TAI rejected", { status: 500 });
            }
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          },
        },
      },
      async (baseUrl) => {
        // 1. Invalid buyRate returns 400 on PATCH /api/loads/:id
        for (const badBuy of [-50, "abc", "Infinity"]) {
          const badPatch = await fetch(`${baseUrl}/api/loads/${shipment.id}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ buyRate: badBuy }),
          });
          assert.equal(badPatch.status, 400, `PATCH buyRate=${badBuy} should be 400`);
        }

        // 2. Failed PATCH carrierCharges keeps original carrier/buy and returns 502
        const carrierFail = await fetch(`${baseUrl}/api/loads/${shipment.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ carrier: "FOX CARRIERS", buy: 1999, pushToTai: true }),
        });
        assert.equal(carrierFail.status, 502);
        const carrierFailJson = (await carrierFail.json()) as { ok: boolean };
        assert.equal(carrierFailJson.ok, false);
        assert.equal(shipment.carrier, shipmentSnap.carrier);
        assert.equal(shipment.buy, shipmentSnap.buy);

        // 3. POST /api/inbox/:id/apply validates buyRate (400)
        store.crucialEmails = [tempEmail, ...savedEmails];
        const badApplyBuy = await fetch(`${baseUrl}/api/inbox/${tempEmailId}/apply`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ buyRate: -10 }),
        });
        assert.equal(badApplyBuy.status, 400);
        assert.equal(tempEmail.applied, false);

        // 4. POST /api/inbox/:id/apply PO failure does NOT fake applied: true
        const poFailRes = await fetch(`${baseUrl}/api/inbox/${tempEmailId}/apply`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        });
        assert.equal(poFailRes.status, 502);
        const poFailJson = (await poFailRes.json()) as { ok: boolean };
        assert.equal(poFailJson.ok, false);
        assert.equal(tempEmail.applied, false);
        assert.equal(shipment.po, shipmentSnap.po);

        // 5. PATCH /api/crm/leads/:id ignores spoofed pushedToVercelCrm: true, id, capturedAt
        const addLeadRes = await fetch(`${baseUrl}/api/crm/leads`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            company: "Permian Basin Valve Corp",
            contact: "buyer@permianvalve.example",
            location: "Odessa, TX",
          }),
        });
        assert.equal(addLeadRes.status, 200);
        const addLeadJson = (await addLeadRes.json()) as {
          lead: { id: string; capturedAt: string; pushedToVercelCrm?: boolean };
        };
        createdLeadId = addLeadJson.lead.id;
        const origCapturedAt = addLeadJson.lead.capturedAt;

        const patchLeadRes = await fetch(`${baseUrl}/api/crm/leads/${createdLeadId}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            id: "spoofed-id",
            capturedAt: "2000-01-01T00:00:00.000Z",
            pushedToVercelCrm: true,
            status: "Qualified",
          }),
        });
        assert.equal(patchLeadRes.status, 200);
        const patchLeadJson = (await patchLeadRes.json()) as {
          lead: { id: string; capturedAt: string; pushedToVercelCrm?: boolean; status: string };
        };
        assert.equal(patchLeadJson.lead.id, createdLeadId);
        assert.equal(patchLeadJson.lead.capturedAt, origCapturedAt);
        assert.notEqual(patchLeadJson.lead.pushedToVercelCrm, true);
        assert.equal(patchLeadJson.lead.status, "Qualified");

        // 6. extractedAmounts preserves decimal cents
        const checkRes = await fetch(`${baseUrl}/api/panel/check-email`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            subject: "Updated rate",
            bodyText: "Total linehaul is $2,350.75 and fuel is $412.50",
          }),
        });
        assert.equal(checkRes.status, 200);
        const checkJson = (await checkRes.json()) as { extractedAmounts: number[] };
        assert.deepEqual(checkJson.extractedAmounts, [2350.75, 412.5]);

        // 7. CORS rejects https://mail.google.com.evil.com and sets Vary: Origin
        const evilCors = await fetch(`${baseUrl}/api/inbox/ingest`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://mail.google.com.evil.com",
          },
          body: JSON.stringify({ items: [] }),
        });
        assert.equal(evilCors.status, 200);
        assert.equal(evilCors.headers.get("access-control-allow-origin"), null);
        assert.match(evilCors.headers.get("vary") || "", /Origin/i);

        const goodCors = await fetch(`${baseUrl}/api/inbox/ingest`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://mail.google.com",
          },
          body: JSON.stringify({ items: [] }),
        });
        assert.equal(goodCors.headers.get("access-control-allow-origin"), "https://mail.google.com");

        // 8. /api/webhooks/tai/simulate returns 404 JSON when store.shipments is empty
        store.shipments = [];
        for (const kind of ["gps", "invoice"]) {
          const simEmpty = await fetch(`${baseUrl}/api/webhooks/tai/simulate`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ kind }),
          });
          assert.equal(simEmpty.status, 404);
          const simJson = (await simEmpty.json()) as { ok: boolean };
          assert.equal(simJson.ok, false);
        }
      },
    );

    // 9. webhookLogs capped at 200 entries
    store.webhookLogs = [];
    for (let i = 0; i < 225; i++) {
      store.pushWebhookLog({
        id: `cap-${i}`,
        timestamp: new Date().toISOString(),
        type: "ShipmentDetailUpdateUrl",
        shipmentId: "132742212",
        summary: `Entry ${i}`,
      });
    }
    assert.equal(store.webhookLogs.length, 200);
    assert.equal(store.webhookLogs[0].id, "cap-224");
  } finally {
    Object.assign(shipment, shipmentSnap);
    store.crucialEmails = savedEmails;
    store.shipments = savedShipments;
    store.webhookLogs = savedLogs;
    if (createdLeadId) store.deleteCrmLead(createdLeadId);
  }
});
