import assert from "node:assert/strict";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";
import { store } from "../server/store";

test("dispatch badge and paged mirror use the same customer scope", async (t) => {
  const seed = store.shipments[0];
  const requests: URL[] = [];
  const client = createClient("https://mirror.fixture.test", "fixture", {
    global: {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        requests.push(url);
        const isShipment = url.pathname.endsWith("/shipments");
        const scoped = url.searchParams.getAll("customer_name").includes("not.ilike.%quality sausage%");
        const dateFiltered = url.searchParams.getAll("or").some((expr) => expr.includes("ship_date.eq."));
        if (dateFiltered && init?.method === "HEAD" && url.searchParams.getAll("status").includes("eq.Dispatched")) {
          return new Response(null, { status: 503 });
        }
        const count = dateFiltered ? 1 : isShipment ? (scoped ? 110 : 125) : 0;
        return new Response(init?.method === "HEAD" ? null : "[]", {
          headers: { "Content-Type": "application/json", "Content-Range": `*/${count}` },
        });
      },
    },
  });
  t.mock.method(store, "getSupabase", () => client);
  await store.refreshFromSupabase();
  const result = await store.queryShipmentsPage({ page: 2 });
  assert.equal(result.source, "mirror", store.supabaseError || undefined);
  assert.equal(result.total, 110);
  assert.equal(result.statusCounts.all, result.total);
  assert.equal(store.liveCounts.totalShipments, result.total);
  const date = "2026-12-09";
  store.shipments = [{ ...seed, shipDateIso: undefined, stops: [{ ...seed.stops[0], readyDate: date }] }];
  requests.length = 0;
  const filtered = await store.queryShipmentsPage({ pickupDate: date, status: "Needs Truck", search: "test" });
  assert.equal(filtered.source, "mirror");
  assert.equal(filtered.total, 1);
  assert.equal(filtered.statusCounts.all, 1);
  assert.equal(filtered.statusCounts["Needs Truck"], 1);
  assert.equal(filtered.statusCounts.Dispatched, undefined);
  assert.ok(requests.length > 1);
  for (const url of requests) {
    const expressions = url.searchParams.getAll("or");
    assert.ok(expressions.some((expr) => expr.includes(`ship_date.eq.${date}`) && expr.includes("ship_date.is.null") && expr.includes(seed.id)));
    assert.ok(expressions.some((expr) => expr.includes("customer_name.ilike.%test%")));
  }
});
