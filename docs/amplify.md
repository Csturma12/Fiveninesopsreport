# Test version on AWS Amplify

Amplify builds the app from GitHub using [`amplify.jsonc`](../amplify.jsonc). Pull requests go to the `preview`
environment. Once this file is on `main`, pushes to `main` go to `production`, if that environment tracks `main`.

## Values to set

In the Amplify console, open the app, choose the `preview` environment and add these. Mark the ones below as secrets.
Then deploy again: values only apply to new deployments. Never put them in this repository or in a chat.

| Name | Secret | What it is |
|---|---|---|
| `GOOGLE_CLIENT_ID` | no | Google sign-in client ID |
| `GOOGLE_CLIENT_SECRET` | yes | Google sign-in client secret |
| `SESSION_SECRET` | yes | A long random password, used only here |
| `APP_BASE_URL` | no | The test site's address, `https://…`, no slash at the end |
| `SUPABASE_URL` | no | Supabase project address |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | Supabase service role key |
| `GOOGLE_MAPS_API_KEY` | yes | Needs Routes API and Places API (New) |

The first three are required: without them the server refuses to start. In Google Cloud, also add
`<APP_BASE_URL>/auth/google/callback` as an authorized redirect URI of the sign-in client.

Do not add `TAI_API_KEY` or `PFD_BASE_URL`: the app ignores them here.

## Before merging

If Amplify's `production` environment tracks `main`, merging starts a deployment there. Add the same values to
`production` first, with its own `APP_BASE_URL` and redirect URI, or turn that tracking off. Without them it will not start.

## What the app enforces itself

`amplify-start.mjs` turns on the rules in `server/amplify.ts`, whatever is set in the console:

- Staff sign-in is always required.
- The app never connects to TAI, and requests to the main dashboard (`/api/pfd`) are refused. Pages that need either show no live data from them.
- The write-back poller never runs here.
- Incoming TAI webhooks are refused unless `TAI_WEBHOOK_SECRET` is set.

## Reading and writing

It reads the live Supabase data, which staff who sign in can see, and it writes to Supabase:

- A carrier or buy change is added to `tai_carrier_assignments`. The poller on Fly sends it to TAI and confirms it,
  the same as for the other dashboards. This is a real change to the load in TAI. If no poller is running on Fly,
  the change stays queued.
- Notes, RateCon status, references and new facilities are saved to Supabase only. They do not reach TAI from here.
- Status changes, sell rates and POD uploads need TAI directly, so they are not sent and the page says so.
- A load built here is not created in TAI. It gets a sandbox ID and is kept in memory only.

To make this version read-only, add `ALLOW_LIVE_TAI_WRITES` = `false` in the console and deploy again. The
`tai_writeback_enabled` switch in Supabase `app_settings` stops queued changes for every dashboard.

## Limits compared with Fly

- The app sleeps when idle, so the first page after a quiet spell is slow and background refreshes stop.
- Connections end after 60 seconds, so live updates reconnect.
- Uploads over 6 MB fail, which includes large POD files.
- Amplify can run several copies of the app. Anything kept only in memory, such as mail sent in by the Gmail extension or
  panel knowledge rules, can disappear or show in one copy and not another, and live updates can be missed until a refresh.
