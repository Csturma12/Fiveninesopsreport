# AWS Deployment Guide (App Runner + ECR + Secrets Manager)

This directory contains CloudFormation scaffolding to deploy **Fiveninesopsreport** to **AWS App Runner** using the hardened multi-stage [`Dockerfile`](../../Dockerfile) (runs as non-root `node`, exposes port `5000`, `HEALTHCHECK` on `/healthz`, remains 100% compatible with Fly.io).

> **Important AWS availability notice (April 30, 2026):** AWS closed App Runner to new customers starting April 30, 2026. Existing App Runner customers can continue creating and running services as normal. For **new AWS accounts** without prior App Runner access — or if you require unbroken long-lived SSE streams — AWS recommends **Amazon ECS Express Mode** / **ECS Fargate + Application Load Balancer (ALB)** using the same container image from `Dockerfile`.

## Prerequisites

1. **AWS CLI v2** installed and configured with credentials that can manage CloudFormation, ECR, IAM roles, App Runner, and read/create Secrets Manager secrets.
2. **Docker** installed and daemon running (builds `linux/amd64` images).
3. **Verify caller identity** before deploying:
   ```bash
   aws sts get-caller-identity
   ```
4. **AWS Secrets Manager secrets** (no secrets are stored in this repo or template):
   Create plain-text Secrets Manager entries in your target region matching `.env.example`:
   - `SESSION_SECRET` (**required** in production — generate with `openssl rand -hex 32`)
   - `GOOGLE_CLIENT_SECRET` (**required** when `AUTH_PROVIDER=google`)
   - `SUPABASE_SERVICE_ROLE_KEY` (required for live Supabase sync)
   - `TAI_WEBHOOK_SECRET` (strongly recommended — see hardening note below)
   - `PFD_GATEWAY_TOKEN` (optional, >= 32 chars; aliases `OPS_GATEWAY_TOKEN` for `/api/pfd/*`)
   - `WORKOS_API_KEY` (optional, only if your WorkOS app requires a client secret when `AUTH_PROVIDER=workos`)

   Example:
   ```bash
   aws secretsmanager create-secret \
     --region us-east-1 \
     --name fivenines-ops/session-secret \
     --secret-string "$(openssl rand -hex 32)"
   ```

   If you encrypt any secret with a customer-managed KMS key (CMK) instead of the default `aws/secretsmanager` key, grant `kms:Decrypt` on that KMS key ARN to `AppRunnerInstanceRole` in `cloudformation.yaml`.

   > Note: App Runner only pulls secret values during deployment. After rotating a secret, trigger a new deployment to pick up the new value. Also note that `PORT` is reserved by App Runner and injected automatically from `ImageConfiguration.Port: "5000"` — do not add `PORT` to `RuntimeEnvironmentVariables`.

## Optional Extra Environment Variables

The CloudFormation template covers all core variables from `.env.example`. If you also use AI assistant, facility lookup, or CRM webhooks, store these in Secrets Manager and add corresponding entries to `RuntimeEnvironmentSecrets` / `AppRunnerSecretsPolicy`:
- `OPENAI_API_KEY` or `GEMINI_API_KEY`
- `GOOGLE_MAPS_API_KEY`
- `CRM_WEBHOOK_SECRET` / `CRM_VERCEL_BYPASS_SECRET` / `CRM_LEADS_WEBHOOK_URL`

## Deploy Commands

### 1. Bootstrap ECR + IAM roles (first time only, optional)
`deploy.sh` handles bootstrap automatically on a new stack, or you can run it explicitly:
```bash
./infra/aws/deploy.sh --region us-east-1 --bootstrap-only
```

### 2. Build, push to ECR, and deploy App Runner
Export non-secret config and **Secrets Manager ARNs** (never raw secret values), then run `deploy.sh`:
```bash
export AWS_REGION=us-east-1
export STACK_NAME=fivenines-ops
export SERVICE_NAME=fivenines-ops
export ECR_REPO_NAME=fivenines-ops

export AUTH_PROVIDER=google
export GOOGLE_CLIENT_ID="<your-google-oauth-client-id>"
export SUPABASE_URL="https://<your-project>.supabase.co"
export GMAIL_FREIGHT_TOOLKIT_OAUTH_CLIENT_IDS="<comma-separated-extension-oauth-client-ids>"

# Secrets Manager ARNs
export SESSION_SECRET_ARN="arn:aws:secretsmanager:us-east-1:<account-id>:secret:fivenines-ops/session-secret-XXXXXX"
export GOOGLE_CLIENT_SECRET_ARN="arn:aws:secretsmanager:us-east-1:<account-id>:secret:fivenines-ops/google-client-secret-XXXXXX"
export SUPABASE_SERVICE_ROLE_KEY_ARN="arn:aws:secretsmanager:us-east-1:<account-id>:secret:fivenines-ops/supabase-service-role-key-XXXXXX"
export TAI_WEBHOOK_SECRET_ARN="arn:aws:secretsmanager:us-east-1:<account-id>:secret:fivenines-ops/tai-webhook-secret-XXXXXX"
# Optional:
# export PFD_BASE_URL="https://primary-freight-dashboard.example.com"
# export PFD_GATEWAY_TOKEN_ARN="arn:aws:secretsmanager:us-east-1:<account-id>:secret:fivenines-ops/pfd-gateway-token-XXXXXX"
# export ALLOW_LIVE_TAI_WRITES="false"   # Keep "false" until ready for live TAI writes

./infra/aws/deploy.sh --region "${AWS_REGION}"
```

On the first deploy (before you know the generated `*.awsapprunner.com` URL), `APP_BASE_URL` can be left blank for `AUTH_PROVIDER=google`. Once `deploy.sh` prints `ServiceURL`, export `APP_BASE_URL="<ServiceURL>"` (or your custom domain) and re-run `./infra/aws/deploy.sh` so OAuth callbacks use a pinned canonical origin.

For `AUTH_PROVIDER=workos`, `APP_BASE_URL` is required at container boot by `assertProductionAuthConfig()`. Map a custom domain first or pass the target HTTPS URL before starting the service.

### 3. Verify
```bash
curl -fsS "https://<service-url>/healthz"
```

## Post-Deploy Checklist

1. **`APP_BASE_URL`**: Set `APP_BASE_URL` to the final HTTPS URL (App Runner default domain or custom domain) and redeploy so auth callbacks and secure cookies match.
2. **OAuth redirect URIs**:
   - **Google OAuth** (`AUTH_PROVIDER=google`): add `https://<your-host>/auth/google/callback` to Authorized redirect URIs in Google Cloud Console.
   - **WorkOS** (`AUTH_PROVIDER=workos`): add `https://<your-host>/auth/workos/callback` in the WorkOS dashboard.
3. **Gmail Chrome extension (`gmail-extension/`)**:
   Update the hardcoded Fly.io URLs if moving the extension to AWS:
   - `gmail-extension/manifest.json` (`host_permissions`)
   - `gmail-extension/background.js` (`INGEST_ENDPOINT`)
   - `gmail-extension/sidepanel.html` (`href` and iframe `src`)
   - `gmail-extension/sidepanel.js` (`PANEL_ORIGIN`)
4. **TAI webhook endpoint & `TAI_WEBHOOK_SECRET` hardening**:
   - Update TAI webhook target URLs to the new AWS HTTPS endpoint.
   - **Hardening note**: `verifyWebhookSecretIfConfigured()` in `server/tai-service.ts` allows webhook requests when `TAI_WEBHOOK_SECRET` is unset (for local/dev compatibility). Always populate `TAI_WEBHOOK_SECRET` in AWS Secrets Manager and pass `TAI_WEBHOOK_SECRET_ARN` in production so inbound webhook endpoints reject unauthenticated callers.
5. **Primary Freight Dashboard gateway (`/api/pfd/*`)**:
   - `PFD_BASE_URL` must use HTTPS outside Fly's private network (`primary-freight-dashboard.internal` is unreachable from AWS).
   - Set `PFD_GATEWAY_TOKEN_ARN` to the same shared secret configured as `OPS_GATEWAY_TOKEN` on `primary-freight-dashboard`.

## Operational Note: `/api/events` SSE and App Runner's 120s HTTP Timeout

AWS App Runner enforces a **120-second total HTTP request timeout** (including response body streaming). Because `/api/events` is a Server-Sent Events (SSE) stream, App Runner closes each SSE stream roughly every 2 minutes.

- The dashboard client uses native browser `EventSource("/api/events")`, which automatically reconnects after disconnect, so live updates continue working with brief reconnects.
- If you need unbroken, long-lived SSE streams (or are deploying from a new AWS account after April 30, 2026), run the exact same `Dockerfile` image on **Amazon ECS Fargate behind an Application Load Balancer (ALB)** (or ECS Express Mode) with a higher ALB idle timeout (e.g., 300–4000s) and SSE keepalive heartbeats.
