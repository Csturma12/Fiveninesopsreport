# Five Nines Gbots functional review

The signed-in browser opened all six dashboard pages and all 15 toolkit views at [Five Nines Gbots](https://fivenines-gbots.fly.dev/). The inbox displayed 74 messages. Dispatch rendered 100 rows on each of the first two pages. Needs Truck returned 415 loads across five pages. No live shipment, billing record, or email was changed during this review. The workflow checks below used the corresponding local application with fixture shipments and outbound TAI writes disabled.

## Dashboard

| Page | Exercised locally | Production acceptance still needed |
| --- | --- | --- |
| Live Ops Inbox | Tender, update and POD filters, side-panel toggle, linked shipment handoff | Capture a real thread from the installed extension and match it to the dashboard inbox |
| Unified Dispatch | Search, pickup date, status, sorting, carrier match and rate confirmation entry points, edit opt-in, read-only stop details, refresh and snapshot recovery. Browser fixtures exercised a second page, an out-of-order response and the result count shrinking to zero. | Verify directory origin, representative shipments, totals, carrier coverage and document access against the staff mirror |
| Compact Builder | Add pickup and drop, expand dimensions, open document and API previews | Facility lookup, document accuracy, booking and read-back with an approved test shipment |
| SalesOps CRM | New and edit forms, CSV import entry point, move a lead into the builder | Real import, export contents and delivery to the external CRM |
| TAI Copilot | Suggested question and fixture-backed carrier, customer and lane queries | Staff-scoped response against current data |
| POD & Webhooks | Simulated GPS and invoice events, POD upload and rejection against mocked TAI | Actual inbound webhook and authorized TAI document read-back |

## Gmail Toolkit

All 15 standalone views rendered. The following controls were exercised using fixture data. Opening a print or file control only checks its entry point.

| View | Controls exercised |
| --- | --- |
| Home | Launch All Loads, BOL, Quote, POD and Sales |
| Inbox | Crucial and matched filters, review extraction, fill builder, check loads |
| Attention | Uncovered, rate/TMS, missing POD, container and AP filters, dispatch handoff |
| Dispatch | Shipment stage filters and BOL sheet |
| All Loads | Generate BOL and clone to builder |
| Rates | Estimate lane pricing and transfer to quote or load builder |
| Tools & Permits | Select trailer profiles and apply dimensions to the builder |
| BOL Generator | Open printable BOL |
| Quote Builder | Add a charge, add tarp terms and convert to load |
| POD Files | Needs POD, verified and all-load filters |
| Sales | Add lead and build load |
| Load Builder | Manual and attachment modes, add pickup and drop, reply/PDF tools |
| Check against loads | Run match and inspect in Dispatch. Empty input did not establish a successful email match. |
| AI Assistant | Active Gmail Thread mode and suggested question |
| AP Emails | Rules and inspect shipment |

## Findings

- Inbox and toolkit dashboard links supplied a shipment ID that Unified Dispatch ignored. Dispatch now focuses the requested load across the full directory and clears any conflicting pickup or status filter.
- A failed directory refresh could leave the previous total attached to a snapshot. Responses could also overwrite a newer search. The board now identifies snapshot results, uses their actual pagination and ignores superseded responses.
- An initial bootstrap failure could leave every dashboard page loading or feed an error payload to the UI. The initial failure now has a Retry action.
- Extension 2.2.0 targeted `fivenines-ops.fly.dev`. Version 2.2.1 targets `fivenines-gbots.fly.dev` for the panel, full dashboard and inbox ingest. An unpacked Chromium run captured a synthetic Gmail row, observed the worker POST to the Gbots URL, opened the dashboard from the panel and verified the message in the inbox. The Gbots URL was routed to a local application instance for this test. The regression test also covers deduplication on a second capture.
- Live Gmail capture, reply insertion, outbound CRM delivery, TAI booking, POD upload and external invoice sync still require end-to-end acceptance. The fixture checks cover application behavior and mocked contracts. They cannot establish last night's production failure rate.
- The live All badge showed 12,966 shipments while the paged directory reported 12,616. The bootstrap counter queried all customers and the paged list excluded hidden customers. The local fix shares the directory query between the page and its total, delivered and cancelled counters. The production discrepancy needs verification after a future release.
