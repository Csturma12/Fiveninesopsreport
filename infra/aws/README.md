# Run Five Nines on AWS (ECS Fargate)

`cloudformation.yaml` runs the repository's [`Dockerfile`](../../Dockerfile) as one ECS Fargate task behind an HTTPS
load balancer. It creates its own network, load balancer, log group (30 days) and image repository. The load balancer
bills by the hour plus usage, and the task bills for its CPU and memory for as long as it runs, even when idle.

App Runner was replaced because AWS closed it to new customers on April 30, 2026.

## Before you start

1. AWS CLI v2 with credentials for CloudFormation, ECR, ECS, EC2 networking, load balancing, IAM, CloudWatch Logs and
   Secrets Manager. Check with `aws sts get-caller-identity`.
2. Docker, running.
3. A hostname you control, such as `ops.example.com`, and an **issued** ACM certificate for it in the same region.
4. Secrets Manager entries, each holding the plain value:

| Secret | Needed for |
|---|---|
| `SESSION_SECRET` | Required (`openssl rand -hex 32`) |
| `GOOGLE_CLIENT_SECRET` | Google sign-in |
| `SUPABASE_SERVICE_ROLE_KEY` | Live loads and the Gmail feed |
| `TAI_WEBHOOK_SECRET` | Required: without it, the webhook endpoints accept unauthenticated calls |
| `GOOGLE_MAPS_API_KEY` | Address suggestions and road miles |
| `PFD_GATEWAY_TOKEN` | Dashboard gateway (same value as `OPS_GATEWAY_TOKEN` there) |
| `WORKOS_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` | Optional |

The Maps key is used by the server, so restrict it by API (Routes API, Places API (New)), not by website.

## Deploy

Pass secret **ARNs**, never secret values:

```bash
export AWS_REGION=us-east-2
export APP_BASE_URL="https://ops.example.com"
export CERTIFICATE_ARN="arn:aws:acm:us-east-2:<account>:certificate/<id>"
export GOOGLE_CLIENT_ID="<google-oauth-client-id>"
export SUPABASE_URL="https://<project>.supabase.co"
export SESSION_SECRET_ARN="arn:aws:secretsmanager:..."
export GOOGLE_CLIENT_SECRET_ARN="arn:aws:secretsmanager:..."
export SUPABASE_SERVICE_ROLE_KEY_ARN="arn:aws:secretsmanager:..."
export TAI_WEBHOOK_SECRET_ARN="arn:aws:secretsmanager:..."
export GOOGLE_MAPS_API_KEY_ARN="arn:aws:secretsmanager:..."
./infra/aws/deploy.sh
```

`./infra/aws/deploy.sh --help` lists every option. After the first deploy:

1. Point the hostname at the load balancer name the script prints.
2. Add `https://<host>/auth/google/callback` (or `/auth/workos/callback`) to the sign-in provider.
3. Check `https://<host>/healthz`.

Each deploy stops the old copy before starting the new one, so expect a minute or two of downtime. A deploy that never
becomes healthy rolls back. After changing a secret, force a new deployment; running tasks keep the old value.

## TAI writes are off

`ALLOW_LIVE_TAI_WRITES`, `TAI_WRITEBACK_ENABLED`, `BILLING_TAI_WRITE_ENABLED`, `TAI_ADDRESS_BOOK_SAVE_ENABLED` and
`TAI_WRITEBACK_POLLER_ENABLED` all default to `false`. While Fly is still running, keep the poller on in only one place,
or both may process the same rows. CloudFormation remembers earlier values, so set a switch back to `false` explicitly.

## Moving off Fly

Until you change these, the extension and webhooks keep using Fly:

- Gmail extension: `manifest.json`, `background.js`, `sidepanel.html` and `sidepanel.js` in `gmail-extension/`.
- TAI webhook target URLs.
- `PFD_BASE_URL` must be a public HTTPS URL. Fly's `.internal` address does not work from AWS.
