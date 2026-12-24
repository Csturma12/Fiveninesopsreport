# Gmail push feed, Google Maps and AWS hosting

**Status:** approved by the owner ("Full live app on AWS").

## Goal
1. The Five Nines inbox shows mail that Gmail Pub/Sub already delivers, and says so when that feed goes quiet.
2. The load builder suggests addresses, and lane quotes use Google road miles.
3. The full app can run on AWS.

## Approaches considered
- **Mail:** (a) read `public.comms_items`, which the existing `gmail-push-ingest` function fills; (b) a second
  Gmail watch in this app. **Picked (a).** Gmail keeps one watch per mailbox and project, so (b) could knock out the first.
- **Live updates:** (a) poll every 45 s; (b) add the table to the Supabase realtime publication. **Picked (a)**: no
  schema change on a shared production database.
- **AWS:** App Runner (closed to new customers since 2026-04-30), Amplify read-only preview, or ECS Fargate behind a
  load balancer. **Picked ECS Fargate**: it runs the whole app, including live updates.

## Rules
- Mail is matched to a load by the feed's own shipment link first, then by load, container, PO or BOL number.
- One row per Gmail thread. Extension and AP rows win over feed rows because they carry the full body.
- Feed rows hold a preview only. The UI says so. General mail never counts as a new tender or a rate mismatch, and it
  cannot write to TAI without explicit reviewed values.
- Feed is "stalled" after 3 hours without a cursor change, or when the Gmail watch has expired. Copy states the last
  update time, because a quiet mailbox looks the same as a broken feed.
- Google is called only from the server. Without a key, or when Google fails, quotes keep today's estimate and are labeled.
- Miles a person typed always win over Google.
- Suggestions are limited to US addresses, because the load builder only accepts 5-digit ZIPs.
- On AWS every TAI write switch and the write-back poller default to off.

## Out of scope
The dashboard's sales-lead finder; changing the shared database; switching the Chrome extension or TAI webhooks to AWS.
