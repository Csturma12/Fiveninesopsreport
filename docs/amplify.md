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

## What the app enforces itself (`server/amplify.ts`)

- Staff sign-in is always required.
- Outside the `production` environment, live TAI writes and the TAI write-back poller are always off.
- In `production`, both stay off unless `ALLOW_LIVE_TAI_WRITES` or `TAI_WRITEBACK_POLLER_ENABLED` is set to `true`.

The test version reads the live Supabase data.

## Limits compared with Fly

- The app sleeps when idle, so the first page after a quiet spell is slow and background refreshes stop.
- Connections end after 60 seconds, so live updates reconnect.
- Uploads over 6 MB fail, which includes large POD files.
- Anything kept only in memory, such as panel knowledge rules, can disappear.
