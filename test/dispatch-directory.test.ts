import assert from "node:assert/strict";
import test from "node:test";
import { createClient } from "@supabase/supabase-js";
import { store } from "../server/store";

test("dispatch badge and paged mirror use the same customer scope", async (t) => {
  const client = createClient("https://mirror.fixture.test", "fixture", {
    global: {
      fetch: async (input, init) => {
        const url = new URL(String(input));
        const isShipment = url.pathname.endsWith("/shipments");
        const scoped = url.searchParams.getAll("customer_name").includes("not.ilike.%quality sausage%");
        const count = isShipment ? (scoped ? 110 : 125) : 0;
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
});
