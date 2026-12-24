# Gmail Feed, Maps and AWS Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Surface the Pub/Sub mail feed, add Google address and mileage lookups, and make the full app deployable on ECS.

**Architecture:** Two server modules (`comms-feed.ts`, `google-maps.ts`) wired into the store and routes; an ECS
Fargate CloudFormation stack replaces App Runner.

**Tech Stack:** Express 5, React 18, Supabase, CloudFormation.

**Spec:** docs/superpowers/specs/2026-12-24-gmail-feed-maps-aws-design.md

## Global Constraints
- `npm run check`, `npm test`, `npm run build` pass. No new runtime dependencies. No secrets in the repo.

## Review Focus
- Decimal (`thread-f:`) and hex thread IDs for one thread: one row.
- New message on a dismissed thread: it reappears; older ones stay hidden.
- Supabase read failure: keep the last good rows and report the feed as unknown.
- Google returns 200 with an error body or no route: labeled estimate.
- City without state, or ZIP only: ZIP routes, a bare city does not.

### Task 1: Mail feed
**Files:** Create `server/comms-feed.ts`, `test/comms-feed.test.ts`, `client/src/components/GmailFeedNotice.tsx`,
`client/src/lib/format-received.ts`; modify `server/store.ts`, `server/routes.ts`,
`server/index.ts`, `shared/tai-webhook-schema.ts`, `client/src/components/panel/InboxStreamView.tsx`, `client/src/App.tsx`.
**Produces:** `normalizeGmailThreadId`, `gmailThreadIdFromUrl`, `evaluateFeedHealth(state, now): GmailFeedHealth`,
`fetchCommsFeed(sb, limit)`, `store.syncCommsFeed()`, `GET /api/inbox` → `feed`.
- [x] Failing tests, implement, pass, commit

### Task 2: Google Maps
**Files:** Create `server/google-maps.ts`, `test/google-maps.test.ts`, `client/src/components/AddressSuggestions.tsx`;
modify `server/routes.ts`, `client/src/components/CompactLoadBuilder.tsx`,
`client/src/components/panel/RatesView.tsx`, `client/src/components/panel/panelTypes.ts`.
**Produces:** `lookupGoogleRoadMiles(input, deps)`, `suggestAddresses(q, facilities, deps)`, `getPlaceAddress(id, deps)`,
`GET /api/addresses/suggest`, `GET /api/addresses/place/:id`, `milesSource` on rate estimates.
- [x] Failing tests, implement, pass, commit

### Task 3: AWS
**Files:** Rewrite `infra/aws/cloudformation.yaml`, `infra/aws/deploy.sh`, `infra/aws/README.md`; modify `.env.example`.
- [x] `cfn-lint` clean, `bash -n` clean, commit
