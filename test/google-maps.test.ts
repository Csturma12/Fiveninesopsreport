import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import express from "express";
import { clearLaneDistanceCache, getPlaceAddress, lookupGoogleRoadMiles, suggestAddresses } from "../server/google-maps";
import { registerApiRoutes } from "../server/routes";
import { store } from "../server/store";

const KEY = "fixture-maps-key";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const lane = { fromCity: "Dallas", fromState: "TX", toCity: "Atlanta", toState: "GA" };

test("road miles come from Routes and are cached", async () => {
  clearLaneDistanceCache();
  let calls = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls += 1;
    assert.match(url, /routes\.googleapis\.com/);
    assert.match(String(init?.body), /Dallas, TX, USA/);
    return json({ routes: [{ distanceMeters: 1256000, duration: "42000s" }] });
  }) as unknown as typeof fetch;
  const first = await lookupGoogleRoadMiles(lane, { apiKey: KEY, fetchImpl });
  assert.deepEqual([first.miles, first.source], [780, "google_routes"]);
  assert.equal((await lookupGoogleRoadMiles(lane, { apiKey: KEY, fetchImpl })).cached, true);
  assert.equal(calls, 1);
});

test("Distance Matrix is the backup, then unavailable; a bad 200 body is not a distance", async () => {
  clearLaneDistanceCache();
  const matrix = (async (url: string) =>
    url.includes("routes.googleapis") ? json({}, 403)
      : json({ status: "OK", rows: [{ elements: [{ status: "OK", distance: { value: 160934 } }] }] })) as unknown as typeof fetch;
  const viaMatrix = await lookupGoogleRoadMiles(lane, { apiKey: KEY, fetchImpl: matrix, skipCache: true });
  assert.deepEqual([viaMatrix.miles, viaMatrix.source], [100, "google_distance_matrix"]);
  const denied = (async () => json({ status: "REQUEST_DENIED", error_message: "x" })) as unknown as typeof fetch;
  const none = await lookupGoogleRoadMiles(lane, { apiKey: KEY, fetchImpl: denied, skipCache: true });
  assert.deepEqual([none.miles, none.source], [null, "unavailable"]);
  const boom = (async () => { throw new Error("network"); }) as unknown as typeof fetch;
  assert.equal((await lookupGoogleRoadMiles(lane, { apiKey: KEY, fetchImpl: boom, skipCache: true })).source, "unavailable");
});

test("no key or an incomplete lane never calls Google; ZIP-only and Canadian lanes do", async () => {
  const never = (async () => assert.fail("must not call Google")) as unknown as typeof fetch;
  assert.equal((await lookupGoogleRoadMiles(lane, { apiKey: "", fetchImpl: never })).source, "unconfigured");
  assert.equal((await lookupGoogleRoadMiles({ ...lane, fromState: "" }, { apiKey: KEY, fetchImpl: never })).source, "incomplete");
  let body = "";
  const ok = (async (_u: string, i?: RequestInit) => { body = String(i?.body); return json({ routes: [{ distanceMeters: 500000 }] }); }) as unknown as typeof fetch;
  await lookupGoogleRoadMiles({ fromZip: "75201", toCity: "Toronto", toState: "ON" }, { apiKey: KEY, fetchImpl: ok, skipCache: true });
  assert.match(body, /75201, USA/);
  assert.match(body, /Toronto, ON, Canada/);
});

test("suggestions list saved facilities first and report Google failures", async () => {
  const facility = { ...store.facilities[0], companyName: "Zebra Cold Storage", city: "Dallas", state: "TX" };
  const ok = (async () => json({ suggestions: [{ placePrediction: { placeId: "ChIJabcdefghijk", text: { text: "Zebra Co, Austin, TX" }, structuredFormat: { mainText: { text: "Zebra Co" } } } }, {}] })) as unknown as typeof fetch;
  const out = await suggestAddresses("zebra", [facility], { apiKey: KEY, fetchImpl: ok });
  assert.equal(out.saved[0].companyName, "Zebra Cold Storage");
  assert.equal(out.google[0].id, "ChIJabcdefghijk");
  assert.equal(out.googleStatus, "ok");
  const bad = (async () => json({}, 403)) as unknown as typeof fetch;
  assert.equal((await suggestAddresses("zebra", [], { apiKey: KEY, fetchImpl: bad })).googleStatus, "unavailable");
  assert.equal((await suggestAddresses("zebra", [], { apiKey: "" })).googleStatus, "unconfigured");
});

test("cities and ZIPs are not offered as stop addresses", async () => {
  const p = (placeId: string, types: string[]) => ({ placePrediction: { placeId, text: { text: placeId }, types } });
  const fetchImpl = (async () =>
    json({ suggestions: [p("city", ["locality", "political"]), p("zip", ["postal_code"]), p("dock", ["storage", "establishment"])] })) as unknown as typeof fetch;
  const out = await suggestAddresses("dallas", [], { apiKey: KEY, fetchImpl });
  assert.deepEqual(out.google.map((g) => g.id), ["dock"]);
});

test("place details become stop fields; a street address is not a company name", async () => {
  const body = (types: string[]) => ({
    displayName: { text: "Main Dock" }, types, nationalPhoneNumber: "(214) 555-0100",
    addressComponents: [
      { longText: "100", types: ["street_number"] }, { longText: "Main St", types: ["route"] },
      { longText: "Dallas", types: ["locality"] }, { longText: "Texas", shortText: "TX", types: ["administrative_area_level_1"] },
      { longText: "75201", types: ["postal_code"] },
    ],
  });
  const f = (types: string[]) => (async () => json(body(types))) as unknown as typeof fetch;
  const biz = await getPlaceAddress("ChIJabcdefghijk", { apiKey: KEY, fetchImpl: f(["storage"]) });
  assert.deepEqual([biz?.companyName, biz?.streetAddress, biz?.city, biz?.state, biz?.zipCode], ["Main Dock", "100 Main St", "Dallas", "TX", "75201"]);
  assert.equal((await getPlaceAddress("ChIJabcdefghijk", { apiKey: KEY, fetchImpl: f(["street_address"]) }))?.companyName, "");
  assert.equal(await getPlaceAddress("../x", { apiKey: KEY, fetchImpl: f([]) }), null);
});

test("rate estimates use Google miles, keep typed miles, and label the fallback", async () => {
  clearLaneDistanceCache();
  let fail = false;
  let calls = 0;
  const mapsFetchImpl = (async () => { calls += 1; return fail ? json({}, 500) : json({ routes: [{ distanceMeters: 1256000 }] }); }) as unknown as typeof fetch;
  const app = express();
  app.use(express.json());
  registerApiRoutes(app, { env: { GOOGLE_MAPS_API_KEY: KEY }, mapsFetchImpl });
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const estimate = async (extra: object = {}) =>
    (await (await fetch(`${base}/api/rates/estimate`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ originCity: "Dallas", originState: "TX", destCity: "Atlanta", destState: "GA", equipment: "Flatbed", ...extra }),
    })).json()) as { estMiles: number; milesSource: string };
  try {
    assert.deepEqual(pick(await estimate()), [780, "google"]);
    calls = 0;
    assert.deepEqual(pick(await estimate({ mileage: 900 })), [900, "entered"]);
    assert.equal(calls, 0);
    clearLaneDistanceCache();
    fail = true;
    assert.match((await estimate()).milesSource, /^(history|default)$/);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
const pick = (e: { estMiles: number; milesSource: string }) => [e.estMiles, e.milesSource];
