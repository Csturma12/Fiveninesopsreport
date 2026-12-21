import test from "node:test";
import assert from "node:assert/strict";
import {
  buildTaiShipmentRequest,
  loadEntryTotals,
  validateTaiLoadEntry,
  type LoadEntry,
} from "../shared/load-entry";
import { isAllowedOwnerEmail, isStaffGoogleIdentity } from "../shared/staff-domains";
import {
  handleTaiInvoiceWebhook,
  handleTaiShipmentWebhook,
  verifyWebhookSecretIfConfigured,
} from "../server/tai-service";
import { isPendingReadBack } from "../server/tai-writeback-poller";
import { store } from "../server/store";
import {
  buildGmailContainerSearchUrl,
  extractContainerNumbers,
  formatContainerCompact,
  sameContainerNumber,
  synthesizeContainerExceptionNote,
} from "../shared/container-extractor";
import { extractLoadEntryFromEmail } from "../shared/email-extractor";
import {
  TAI_ACCESSORIAL_CATALOG,
  TAI_ACCESSORIAL_COUNT,
  searchTaiAccessorials,
} from "../shared/accessorial-options";
import { validateStateZipMatch } from "../shared/us-zip-ranges";
import { searchFacilityAndMapsCandidates } from "../server/facility-search";

function makeSampleEntry(): LoadEntry {
  return {
    shipmentType: "Truckload",
    status: "Committed",
    customer: { name: "Larkin Refractory", taiOrganizationId: "" },
    references: {
      customerPO: "42705",
      bolNumber: "42705",
      invoiceRef: "42705",
      carrierProNumber: "",
      pickupNumber: "",
    },
    stops: [
      {
        stopType: "First Pickup",
        companyName: "CeramSource",
        streetAddress: "400 Enterprise Dr",
        city: "Beaver Falls",
        state: "PA",
        zipCode: "15010",
        country: "USA",
        contactName: "",
        phone: "",
        instructions: "",
        readyDate: "2026-11-16",
        timeOpen: "08:00",
        timeClose: "14:00",
        appointmentRequired: false,
      },
      {
        stopType: "Last Drop",
        companyName: "Larkin Refractory",
        streetAddress: "2331 Varkel Way",
        city: "Lithonia",
        state: "GA",
        zipCode: "30058",
        country: "USA",
        contactName: "",
        phone: "",
        instructions: "",
        readyDate: "2026-11-17",
        timeOpen: "07:00",
        timeClose: "10:00",
        appointmentRequired: true,
      },
    ],
    items: [
      {
        description: "Ceramic Fiber Blankets",
        packagingType: "Pallet",
        handlingQuantity: 6,
        piecesTotal: 6,
        weightTotal: 6644,
        hazardousMaterial: false,
        freightClass: "No Class",
        referenceNumber: "",
      },
    ],
    accessorials: [{ scope: "pickup", code: "TARP", name: "Tarp Fee", sell: 150, buy: 100 }],
    equipment: {
      trailerSize: "Full",
      trailerType: "48 ft Flatbed | Tarp",
      equipmentLength: "48",
      mileage: 648,
      stackable: false,
    },
    pricing: { linehaulSell: 2850, fuelSell: 0, linehaulBuy: 2300, fuelBuy: 0 },
    carrier: { name: "", serviceLevel: "Normal" },
    specialInstructions: "8ft Tarps Required",
    sendToTai: true,
  };
}

test("unlinked TAI customer validates cleanly and omits customerId on CommitDomesticShipmentRequest", () => {
  const entry = makeSampleEntry();
  const issues = validateTaiLoadEntry(entry);
  assert.equal(issues.length, 0);

  const req = buildTaiShipmentRequest(entry);
  assert.equal("customerId" in req, false);
  assert.equal(req.trailerType, "48 ft Flatbed | Tarp");
  const totals = loadEntryTotals(entry);
  assert.equal(totals.totalSell, 3000);
  assert.equal(totals.totalBuy, 2400);
  assert.equal(totals.totalMargin, 600);
});

test("linked TAI customer emits numeric customerId", () => {
  const entry = makeSampleEntry();
  entry.customer.taiOrganizationId = "698049";
  const req = buildTaiShipmentRequest(entry);
  assert.equal(req.customerId, 698049);
});

test("missing Origin/Dest ZIP or missing Commodity Line 2 description/weight/pieces is caught pre-flight", () => {
  const entry = makeSampleEntry();
  entry.stops[0].zipCode = "";
  entry.stops[1].zipCode = "";
  entry.items.push({
    description: "",
    packagingType: "Pallet",
    handlingQuantity: 4,
    piecesTotal: 0,
    weightTotal: 0,
    hazardousMaterial: false,
    freightClass: "No Class",
    referenceNumber: "",
  });

  const issues = validateTaiLoadEntry(entry);
  const messages = issues.map((i) => i.message).join(" | ");
  assert.match(messages, /origin zip code is required/i);
  assert.match(messages, /destination zip code is required/i);
  assert.match(messages, /Commodity Line 2: Commodity must include a description/i);
  assert.match(messages, /Commodity Line 2: piece count must be at least 1/i);
});

test("inbound TAI ShipmentDetailUpdateUrl & InvoiceCreateWithShipmentUrl webhooks update shipment state", () => {
  const wh = handleTaiShipmentWebhook({
    shipmentId: "132738007",
    status: "In Transit",
    locationString: "Memphis, TN 38141",
    totalBuy: 6500,
  });
  assert.equal(wh.ok, true);
  assert.equal(wh.shipment?.stage, "In transit");

  const inv = handleTaiInvoiceWebhook({
    shipmentId: "132738007",
    invoiceNumber: "INV-99401",
    invoiceType: "AR",
    totalAmount: 6950,
  });
  assert.equal(inv.ok, true);
  assert.match(String(inv.shipment?.invoiceStatus), /INV-99401/);
});

test("staff gate allows Chris owner emails by default and blocks others unless in ALLOWED_STAFF_EMAILS", () => {
  assert.equal(isStaffGoogleIdentity("chriss@primarycompanies.com", "primarycompanies.com", ""), true);
  assert.equal(isStaffGoogleIdentity("chris@shipfivenines.com", "shipfivenines.com", ""), true);
  assert.equal(isStaffGoogleIdentity("other@primarycompanies.com", "primarycompanies.com", ""), false);
  assert.equal(isAllowedOwnerEmail("other@primarycompanies.com", "other@primarycompanies.com"), true);
  assert.equal(isStaffGoogleIdentity("other@primarycompanies.com", "primarycompanies.com", "*"), true);
  assert.equal(isStaffGoogleIdentity("stranger@gmail.com", "gmail.com", "*"), false);
  assert.equal(isStaffGoogleIdentity("chriss@primarycompanies.com", "evil.com", "*"), false);
});

test("pending read-back marker is detected so parked rows are re-read without re-sending PUT", () => {
  const marker = isPendingReadBack({
    awaitingReadBack: true,
    writeSentAt: "2026-11-15T18:00:00.000Z",
    readBackRounds: 2,
    writeResponse: { ok: true },
  });
  assert.ok(marker);
  assert.equal(marker.readBackRounds, 2);
  assert.equal(isPendingReadBack({ ok: true }), null);
  assert.equal(verifyWebhookSecretIfConfigured({}), true);
});

test("container extractor correlates CAAU724710-0 / CAAU7247100 and synthesizes TONU forklift breakdown notes", () => {
  const extracted = extractContainerNumbers("Subject: IMC CAAU724710-0 — Shipment ID: 132702126");
  assert.deepEqual(extracted, ["CAAU724710-0"]);
  assert.equal(formatContainerCompact(extracted[0]), "CAAU7247100");
  assert.equal(sameContainerNumber("CAAU724710-0", "caau7247100"), true);

  const searchUrl = buildGmailContainerSearchUrl("CAAU724710-0", "132702126");
  assert.match(searchUrl, /CAAU724710-0/);
  assert.match(searchUrl, /CAAU7247100/);
  assert.match(searchUrl, /132702126/);

  const synth = synthesizeContainerExceptionNote([
    "Here is the Carrier Confirmation TONU for shipment 132702126",
    "This one didn't pickup because forklift went down, paid a TONU and waiting for the forklift to be repaired",
  ]);
  assert.equal(synth.hasTonu, true);
  assert.equal(synth.hasEquipmentIssue, true);
  assert.match(String(synth.note), /TONU PAID/i);
  assert.match(String(synth.note), /forklift/i);
});

test("SalesOps CRM CRUD and inbox/shipment delete operations persist cleanly on store", () => {
  const created = store.addCrmLead({
    company: "Test Foundry LLC",
    contact: "Alex Ops",
    email: "alex@testfoundry.com",
    location: "Birmingham, AL",
    source: "Manual",
    evidence: "Flatbed lanes",
  });
  assert.equal(created.duplicate, false);
  assert.ok(store.crmLeads.some((l) => l.id === created.lead.id));

  const updated = store.updateCrmLead(created.lead.id, { status: "Converted" });
  assert.equal(updated?.status, "Converted");
  assert.ok(store.customers.some((c) => c.name === "TEST FOUNDRY LLC"));

  assert.equal(store.deleteCrmLead(created.lead.id), true);
  assert.equal(store.crmLeads.some((l) => l.id === created.lead.id), false);

  const firstEmailId = store.crucialEmails[0]?.id;
  if (firstEmailId) {
    assert.equal(store.dismissEmail(firstEmailId), true);
    assert.equal(store.dismissedEmailIds.has(firstEmailId), true);
  }
});

test("email extractor parses Larkin Zelienople PA 16063 -> Lithonia GA 30058 4ft tarp tender with TAI-valid ZIPs", () => {
  const result = extractLoadEntryFromEmail(
    {
      subject: "Pickup tomorrow Zelienople PA to Lithonia GA",
      sender: "shipping@larkinrefractory.com",
      bodyText: [
        "Please book truck to pick up tomorrow at 300 Tomlinson Drive, Zelienople, PA 16063",
        "Deliver to Larkin Refractory Solutions, 2331 Varkel Way, Lithonia, GA 30058.",
        "16 pallets - refractory brick and Insulating Fire Brick, 45,727 lbs. PO P261110BD / P260914BD.",
        "Flatbed or Conestoga OK, if flatbed take 4' tarps.",
      ].join("\n"),
    },
    store.customers,
    store.facilities,
  );

  assert.equal(result.entry.customer.name, "LARKIN REFRACTORY SOLUTIONS");
  assert.equal(result.entry.customer.taiOrganizationId, "698049");
  assert.equal(result.entry.stops[0].city, "Zelienople");
  assert.equal(result.entry.stops[0].state, "PA");
  assert.equal(result.entry.stops[0].zipCode, "16063");
  assert.equal(result.entry.stops[1].city, "Lithonia");
  assert.equal(result.entry.stops[1].state, "GA");
  assert.equal(result.entry.stops[1].zipCode, "30058");
  assert.equal(result.entry.items[0].piecesTotal, 16);
  assert.equal(result.entry.items[0].weightTotal, 45727);
  assert.equal(result.entry.equipment.trailerType, "48 ft Flatbed | Tarp");
  assert.match(result.entry.specialInstructions, /4ft Tarps Required/i);
  assert.ok(result.alternateEquipment.includes("53 ft Conestoga / Curtain Side"));
  assert.equal(validateTaiLoadEntry(result.entry).length, 0);
});

test("TAI_ACCESSORIAL_CATALOG has 563 active charges excluding test IDs 348, 356, 496 and searches #223 and Pier Pass", () => {
  assert.equal(TAI_ACCESSORIAL_CATALOG.length, 563);
  assert.equal(TAI_ACCESSORIAL_COUNT, 563);

  const catalogIds = new Set(TAI_ACCESSORIAL_CATALOG.map((item) => item.backOfficeId));
  assert.equal(catalogIds.has(348), false);
  assert.equal(catalogIds.has(356), false);
  assert.equal(catalogIds.has(496), false);

  const byId = searchTaiAccessorials("223");
  assert.ok(byId.length >= 1);
  assert.equal(byId[0].backOfficeId, 223);
  assert.equal(byId[0].name, "Tarp Fee - Shipment");
  assert.equal(byId[0].scope, "shipment");

  const byPierPass = searchTaiAccessorials("Pier Pass");
  const pierPass = byPierPass.find((item) => item.backOfficeId === 145);
  assert.ok(pierPass);
  assert.equal(pierPass.name, "Pier Pass - Shipment");
  assert.equal(pierPass.scope, "shipment");
});

test("validateStateZipMatch and validateTaiLoadEntry catch East Canton OH vs Greensboro NC 27409 cross-state ZIP mismatch", () => {
  const mismatch = validateStateZipMatch("OH", "27409");
  assert.equal(mismatch.valid, false);
  assert.equal(mismatch.expectedState, "NC");
  assert.match(String(mismatch.message), /ZIP 27409 belongs to NC, not OH/i);

  const validOh = validateStateZipMatch("OH", "44730");
  assert.equal(validOh.valid, true);
  assert.equal(validOh.expectedState, "OH");

  const entry = makeSampleEntry();
  entry.stops[0] = {
    ...entry.stops[0],
    companyName: "RESCO PRODUCTS INC",
    streetAddress: "6878 Osnaburg Street Southeast",
    city: "East Canton",
    state: "OH",
    zipCode: "27409",
  };

  const blocked = validateTaiLoadEntry(entry);
  assert.ok(
    blocked.some(
      (issue) => issue.field === "stops.0.zipCode" && /27409 belongs to NC, not OH/i.test(issue.message),
    ),
  );

  entry.stops[0].zipCode = "44730";
  assert.equal(validateTaiLoadEntry(entry).length, 0);
});

test("searchFacilityAndMapsCandidates returns East Canton OH 44730 first and keeps Greensboro NC 27409 intact", async () => {
  const result = await searchFacilityAndMapsCandidates(
    { companyName: "RESCO PRODUCTS INC", city: "East Canton", state: "OH" },
    store.facilities,
  );
  assert.equal(result.ok, true);
  assert.ok(result.candidates.length >= 2);

  const eastCantonIdx = result.candidates.findIndex(
    (c) => c.city.toLowerCase() === "east canton" && c.state === "OH" && c.zipCode === "44730",
  );
  const greensboroIdx = result.candidates.findIndex(
    (c) => c.city.toLowerCase() === "greensboro" && c.state === "NC" && c.zipCode === "27409",
  );

  assert.equal(eastCantonIdx, 0);
  assert.ok(greensboroIdx > 0);
  assert.equal(result.candidates[eastCantonIdx].streetAddress, "6878 Osnaburg Street Southeast");
  assert.equal(result.candidates[eastCantonIdx].zipCode, "44730");
  assert.equal(result.candidates[greensboroIdx].streetAddress, "4521 NORTHLINE DR");
  assert.equal(result.candidates[greensboroIdx].zipCode, "27409");
});

test("buildTaiShipmentRequest prepends HAZMAT to pickup instructions when hazardousMaterial is true", () => {
  const entry = makeSampleEntry();
  entry.items[0].hazardousMaterial = true;
  entry.stops[0].instructions = "Check in at North Gate";
  entry.accessorials = [
    { scope: "shipment", code: "223", name: "Tarp Fee - Shipment", sell: 150, buy: 100 },
  ];

  const req = buildTaiShipmentRequest(entry);
  const stops = req.stops as Array<{ instructions?: string }>;
  assert.match(String(stops[0]?.instructions), /^HAZMAT \| Check in at North Gate \| 8ft Tarps Required$/);

  const accessorialCodes = req.accessorialCodes as Array<{ code: string; name: string }>;
  assert.deepEqual(accessorialCodes, [{ code: "223", name: "Tarp Fee - Shipment" }]);
});

test("email extractor regression checks: ReDoS speed, commodity preservation, dates, weights, packaging, IMC domain, PO box, negation", () => {
  const redosInput = "123 Main St" + " ".repeat(600) + "X";
  const t0 = performance.now();
  const redosRes = extractLoadEntryFromEmail({ subject: "Load", bodyText: redosInput }, [], []);
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 5, `expected ReDoS benchmark < 5ms, got ${elapsedMs.toFixed(2)}ms`);
  assert.equal(redosRes.entry.stops[0].city, "");

  for (const comm of ["office supplies", "food products", "frozen poultry"]) {
    const res = extractLoadEntryFromEmail(
      { subject: "Quote", bodyText: `10 pallets of ${comm}` },
      [],
      [],
    );
    assert.ok(
      res.entry.items[0].description.toLowerCase().includes(comm),
      `expected commodity to preserve "${comm}", got "${res.entry.items[0].description}"`,
    );
  }

  const lowercaseState = extractLoadEntryFromEmail(
    { subject: "Quote", bodyText: "300 Tomlinson Drive, Zelienople, in 16063" },
    [],
    [],
  );
  assert.equal(lowercaseState.entry.stops[0].state, "");

  const invalidSlash = extractLoadEntryFromEmail(
    { subject: "Quote", bodyText: "Pickup 99/99 for 500 lbs crate" },
    [],
    [],
  );
  assert.match(invalidSlash.entry.stops[0].readyDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.notEqual(invalidSlash.entry.stops[0].readyDate.slice(5), "99-99");
  assert.ok(invalidSlash.entry.stops[1].readyDate >= invalidSlash.entry.stops[0].readyDate);
  assert.equal(invalidSlash.entry.items[0].weightTotal, 500);

  const farFuture = extractLoadEntryFromEmail(
    { subject: "Quote", bodyText: "Pickup 2027-06-15, total weight: 32,000 lbs (16,000 lbs pallet 1, 16,000 lbs pallet 2)" },
    [],
    [],
  );
  assert.equal(farFuture.entry.stops[0].readyDate, "2027-06-15");
  assert.equal(farFuture.entry.stops[1].readyDate, "2027-06-16");
  assert.equal(farFuture.entry.items[0].weightTotal, 32000);

  const coilRes = extractLoadEntryFromEmail({ subject: "Quote", bodyText: "2 coils steel, 40,000 lbs" }, [], []);
  assert.notEqual(coilRes.entry.items[0].packagingType, "Coil");
  assert.equal(validateTaiLoadEntry({ ...makeSampleEntry(), items: coilRes.entry.items }).length, 0);

  const drumRes = extractLoadEntryFromEmail({ subject: "Quote", bodyText: "4 drums resin, 2,000 lbs" }, [], []);
  assert.equal(drumRes.entry.items[0].packagingType, "Drum");

  const simcorp = extractLoadEntryFromEmail(
    { subject: "Inquiry", sender: "ops@simcorp.com", bodyText: "PO Box 12345, need quote" },
    [],
    [],
  );
  assert.equal(simcorp.entry.customer.name, "");
  assert.equal(simcorp.entry.references.customerPO, "");

  const negatedEquip = extractLoadEntryFromEmail(
    { subject: "Quote", bodyText: "not flatbed, need reefer from Dallas TX to Houston TX" },
    [],
    [],
  );
  assert.equal(negatedEquip.entry.equipment.trailerType, "53 ft Van | Reefer");

  const conestoga = extractLoadEntryFromEmail(
    { subject: "Quote", bodyText: "Need 53 ft Conestoga" },
    [],
    [],
  );
  assert.ok(!conestoga.alternateEquipment.includes(conestoga.entry.equipment.trailerType));
});

test("shared contracts: load-entry dates/times/weights/hazmat/shipmentId, tai status negations, staff wildcard, accessorials limit, container notes, ZIP overrides", async () => {
  const { extractTaiShipmentId } = await import("../shared/load-entry");
  const { deriveRateconStatus, extractDateShort, mapTaiStatusToStage } = await import("../shared/tai-webhook-schema");
  const { searchAccessorials } = await import("../shared/accessorial-options");
  const { PFD_BLOCKED_PATH_PREFIXES } = await import("../shared/pfd-endpoints");
  const { stateForZip } = await import("../shared/us-zip-ranges");

  const badEntry = makeSampleEntry();
  badEntry.stops[0].readyDate = "2026-02-31";
  badEntry.stops[0].timeOpen = "25:99";
  badEntry.items[0].weightTotal = -10;
  badEntry.items[0].piecesTotal = Number.NaN;
  const badFields = validateTaiLoadEntry(badEntry).map((i) => i.field);
  assert.ok(badFields.includes("stops.0.readyDate"));
  assert.ok(badFields.includes("stops.0.timeOpen"));
  assert.ok(badFields.includes("items.0.weightTotal"));
  assert.ok(badFields.includes("items.0.piecesTotal"));

  const singleDigit = makeSampleEntry();
  singleDigit.stops[0].timeOpen = "8:00";
  singleDigit.stops[0].instructions = "Non-hazmat dock";
  singleDigit.items[0].hazardousMaterial = true;
  singleDigit.accessorials = [{ scope: "" as "shipment", code: "223", name: "Tarp Fee", sell: 0, buy: 0 }];
  const singleReq = buildTaiShipmentRequest(singleDigit);
  const firstStop = (singleReq.stops as Array<{ estimatedReadyDateTime?: string; instructions?: string }>)[0];
  assert.equal(firstStop.estimatedReadyDateTime, "2026-11-16T08:00:00");
  assert.match(String(firstStop.instructions), /^HAZMAT \|/);

  assert.equal(extractTaiShipmentId({ id: 12, data: { shipmentId: 132738007 } }), "132738007");
  assert.equal(extractTaiShipmentId({ id: 42 }), "");

  assert.equal(mapTaiStatusToStage("Unassigned", "FOX CARRIERS"), "Needs truck");
  assert.equal(mapTaiStatusToStage("", "FOX CARRIERS"), "Needs truck");
  assert.equal(mapTaiStatusToStage("Undelivered", "FOX CARRIERS"), "Assigned");
  assert.equal(mapTaiStatusToStage("Not Delivered", ""), "Needs truck");
  assert.equal(mapTaiStatusToStage("Incomplete", ""), "Needs truck");
  assert.equal(mapTaiStatusToStage("Not picked up", "FOX CARRIERS"), "Assigned");
  assert.equal(mapTaiStatusToStage("Unloaded", "FOX CARRIERS"), "Assigned");
  assert.equal(deriveRateconStatus({ tai_raw_status: "Picked Up" }), "Sent");
  assert.equal(deriveRateconStatus({ status: "Invoiced" }), "Sent");
  assert.equal(extractDateShort("2026-13-45"), "TBD");
  assert.equal(extractDateShort("2026-00-00"), "TBD");
  assert.equal(extractDateShort("2026-02-31"), "TBD");

  assert.equal(isAllowedOwnerEmail("stranger@gmail.com", "*"), false);
  assert.equal(isAllowedOwnerEmail("other@primarycompanies.com", "*"), true);

  assert.deepEqual(searchAccessorials("tarp", new Set(), -5), []);
  assert.ok(PFD_BLOCKED_PATH_PREFIXES.includes("/api/outlook/auth-"));

  assert.equal(stateForZip("20301"), "VA");
  assert.equal(stateForZip("20331"), "MD");
  assert.equal(stateForZip("96940"), "PW");
  assert.equal(stateForZip("96941"), "FM");
  assert.equal(stateForZip("96950"), "MP");
  assert.equal(stateForZip("96960"), "MH");

  assert.equal(synthesizeContainerExceptionNote(["no tonu on this load"]).hasTonu, false);
  assert.equal(synthesizeContainerExceptionNote(["please mark down gate code"]).hasEquipmentIssue, false);
  assert.equal(synthesizeContainerExceptionNote(["forklift was repaired, ready to load"]).hasEquipmentIssue, false);
  assert.equal(synthesizeContainerExceptionNote(["driver didn\u2019t pick up"]).hasEquipmentIssue, true);
});
