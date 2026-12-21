import type { OpsShipment, BootstrapPayload } from "../shared/tai-webhook-schema";

type Row = Record<string, string | number | null>;
interface Snapshot {
  asOf: string;
  columns: string[];
  shipments: Array<Array<string | number | null>>;
  customers: Row[];
  carriers: Row[];
  facilities: Row[];
}

export const previewActive = (s: OpsShipment) =>
  ["Committed", "Dispatched", "In Transit", "Quote", "Out for Delivery"].includes(s.rawStatus);
export const previewTransit = (s: OpsShipment) => previewActive(s) &&
  (s.rawStatus === "In Transit" || /in\s*transit|out\s*for\s*delivery/i.test(s.taiRawStatus || s.rawStatus));
export const previewUncovered = (s: OpsShipment) => s.rawStatus === "Committed" && !s.carrier.trim();

export async function readPreview(map: (row: Row) => OpsShipment) {
  const token = process.env.OPS_READER_TOKEN;
  const apikey = process.env.OPS_READER_PUBLIC;
  if (!token || !apikey || process.env.OPS_AMPLIFY_PREVIEW !== "true") throw Error("Preview reader unavailable");
  const response = await fetch("https://nonqwidfqrklksjluloz.supabase.co/rest/v1/rpc/ops_preview_snapshot", {
    method: "POST", headers: { apikey, "x-ops-reader": token, "Content-Type": "application/json" },
    body: "{}", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw Error("Preview read failed (" + response.status + ")");
  const data: Snapshot = await response.json();
  const shipments = data.shipments.map(values =>
    map(Object.fromEntries(data.columns.map((key, i) => [key, values[i]]))));
  const customers = data.customers.map(c => ({
    name: String(c.name || ""), taiOrgId: String(c.tai_organization_id ?? ""), city: "", state: "",
  }));
  const carriers = data.carriers.map(c => ({
    name: String(c.name || ""), mc: String(c.mc_number || ""), dot: String(c.dot_number || ""),
    taiMasterId: String(c.tai_carrier_master_id ?? ""), scac: "",
    insuranceStatus: c.insurance_expiry ? "Exp " + String(c.insurance_expiry).slice(0,10) : "Unknown",
  }));
  const facilities = data.facilities.map(f => ({
    id: String(f.id), label: [f.company_name, f.city, f.state].filter(Boolean).join(", "),
    companyName: String(f.company_name || ""), city: String(f.city || ""), state: String(f.state || ""),
    zipCode: String(f.zip_code || ""), streetAddress: "", contactName: "", phone: "",
  }));
  const counts = {
    totalShipments: shipments.length, uncoveredCommitted: shipments.filter(previewUncovered).length,
    coveredCommitted: shipments.filter(s => s.rawStatus === "Committed" && s.carrier.trim()).length,
    dispatched: shipments.filter(s => s.rawStatus === "Dispatched").length,
    inTransit: shipments.filter(previewTransit).length,
    delivered: shipments.filter(s => s.rawStatus === "Delivered").length,
    cancelled: shipments.filter(s => /^cancel/i.test(s.rawStatus)).length,
    customers: customers.length, carriers: carriers.length, facilities: facilities.length,
  };
  const day = (ago: number) => new Date(Date.parse(data.asOf) - ago * 86400000).toISOString().slice(0, 10);
  const today = day(0), first = day(29), week = day(6);
  const actual = shipments.filter(s => !/^(quote|cancel)/i.test(s.rawStatus));
  const month = actual.filter(s => s.shipDateIso && s.shipDateIso >= first && s.shipDateIso <= today);
  const sum = (field: "sell" | "buy") => month.reduce((n,s) => n + Math.round(s[field] * 100), 0) / 100;
  const kpis: BootstrapPayload["kpis"] = {
    totalShipments: counts.totalShipments, loads30d: month.length, rev30d: sum("sell"), buy30d: sum("buy"),
    pickedUp7d: month.filter(s => s.shipDateIso! >= week && /dispatched|in transit|delivered|complete/i.test(s.rawStatus)).length,
    delivered7d: actual.filter(s => s.delivDateIso && s.delivDateIso >= week && s.delivDateIso <= today && s.rawStatus === "Delivered").length,
    uncoveredCommitted: counts.uncoveredCommitted, inTransitNow: counts.inTransit,
    missingPodDelivered: actual.filter(s => s.rawStatus === "Delivered" && !s.podCount && s.podStatus !== "found").length,
    emailPodReady: 0, openApTasks: 0,
    tmsMismatches: actual.filter(s => s.sell > 0 && s.buy > s.sell).length,
    customersCount: customers.length, carriersCount: carriers.length, facilitiesCount: facilities.length,
  };
  return { shipments, customers, carriers, facilities, liveCounts: counts, kpis, lastSyncAt: data.asOf };
}
