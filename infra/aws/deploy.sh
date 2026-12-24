#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"
TEMPLATE_FILE="${SCRIPT_DIR}/cloudformation.yaml"

AWS_REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-}}"
STACK_NAME="${STACK_NAME:-fivenines-ops}"
SERVICE_NAME="${SERVICE_NAME:-fivenines-ops}"
ECR_REPO_NAME="${ECR_REPO_NAME:-fivenines-ops}"
IMAGE_TAG="${IMAGE_TAG:-}"
BOOTSTRAP_ONLY="false"

usage() {
  cat <<'EOF'
Usage: infra/aws/deploy.sh [options]

Options:
  --region REGION         AWS region (or set AWS_REGION / AWS_DEFAULT_REGION)
  --stack-name NAME       CloudFormation stack name (default: fivenines-ops)
  --service-name NAME     ECS service name (default: fivenines-ops)
  --ecr-repo NAME         ECR repository name (default: fivenines-ops)
  --image-tag TAG         Container image tag (default: git short SHA or UTC timestamp)
  --bootstrap-only        Create only the ECR repository on a new stack, then stop
  -h, --help              Show this help message

Required environment variables when deploying the service (not --bootstrap-only):
  APP_BASE_URL                     Public HTTPS URL on your own domain (https://ops.example.com)
  CERTIFICATE_ARN                  ACM certificate ARN for that hostname, in the same region
  SESSION_SECRET_ARN               Secrets Manager ARN for SESSION_SECRET
  TAI_WEBHOOK_SECRET_ARN           Secrets Manager ARN for TAI_WEBHOOK_SECRET
  AUTH_PROVIDER                    "google" (default) or "workos"
  When AUTH_PROVIDER=google:
    GOOGLE_CLIENT_ID               Google OAuth 2.0 client ID
    GOOGLE_CLIENT_SECRET_ARN       Secrets Manager ARN for GOOGLE_CLIENT_SECRET
  When AUTH_PROVIDER=workos:
    WORKOS_CLIENT_ID               WorkOS client ID

Optional environment variables:
  SUPABASE_URL                     Supabase project HTTPS URL
  SUPABASE_SERVICE_ROLE_KEY_ARN    Secrets Manager ARN for SUPABASE_SERVICE_ROLE_KEY
  WORKOS_API_KEY_ARN               Secrets Manager ARN for WORKOS_API_KEY
  PFD_GATEWAY_TOKEN_ARN            Secrets Manager ARN for PFD_GATEWAY_TOKEN
  GOOGLE_MAPS_API_KEY_ARN          Secrets Manager ARN for GOOGLE_MAPS_API_KEY (addresses, road miles)
  OPENAI_API_KEY_ARN               Secrets Manager ARN for OPENAI_API_KEY
  GEMINI_API_KEY_ARN               Secrets Manager ARN for GEMINI_API_KEY
  PFD_BASE_URL                     Primary Freight Dashboard HTTPS URL
  PFD_GATEWAY_TIMEOUT_MS           Gateway timeout in ms (default: 60000)
  GMAIL_FREIGHT_TOOLKIT_OAUTH_CLIENT_IDS
  ALLOWED_STAFF_EMAILS
  TAI_BASE_URL
  ALLOW_LIVE_TAI_WRITES            "true" or "false" (default: "false")
  TAI_WRITEBACK_ENABLED            "true" or "false" (default: "false")
  BILLING_TAI_WRITE_ENABLED        "true" or "false" (default: "false")
  TAI_ADDRESS_BOOK_SAVE_ENABLED    "true" or "false" (default: "false")
  TAI_WRITEBACK_POLLER_ENABLED     "true" or "false" (default: "false")
  TAI_WRITEBACK_POLLER_SCOPE       "own" or "all" (default: "own")
  TEE_WEBHOOK_URL
  TASK_CPU                         Default: 512
  TASK_MEMORY                      Default: 1024
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --region)
      [[ $# -ge 2 ]] || { echo "Error: --region requires a value." >&2; exit 1; }
      AWS_REGION="$2"
      shift 2
      ;;
    --stack-name)
      [[ $# -ge 2 ]] || { echo "Error: --stack-name requires a value." >&2; exit 1; }
      STACK_NAME="$2"
      shift 2
      ;;
    --service-name)
      [[ $# -ge 2 ]] || { echo "Error: --service-name requires a value." >&2; exit 1; }
      SERVICE_NAME="$2"
      shift 2
      ;;
    --ecr-repo)
      [[ $# -ge 2 ]] || { echo "Error: --ecr-repo requires a value." >&2; exit 1; }
      ECR_REPO_NAME="$2"
      shift 2
      ;;
    --image-tag)
      [[ $# -ge 2 ]] || { echo "Error: --image-tag requires a value." >&2; exit 1; }
      IMAGE_TAG="$2"
      shift 2
      ;;
    --bootstrap-only)
      BOOTSTRAP_ONLY="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Error: Unknown argument: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

for cmd in aws docker; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "Error: Required CLI '$cmd' is not installed or not on PATH." >&2
    exit 1
  fi
done

if [[ ! -f "${TEMPLATE_FILE}" ]]; then
  echo "Error: CloudFormation template not found at ${TEMPLATE_FILE}" >&2
  exit 1
fi

if [[ -z "${AWS_REGION}" ]]; then
  AWS_REGION="$(aws configure get region 2>/dev/null || true)"
fi
if [[ -z "${AWS_REGION}" ]]; then
  echo "Error: AWS region not set. Pass --region or export AWS_REGION." >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "Error: Docker daemon is not running or not accessible." >&2
  exit 1
fi

echo "Verifying AWS caller identity..."
aws sts get-caller-identity --region "${AWS_REGION}" --output table >/dev/null

AWS_ACCOUNT_ID="$(aws sts get-caller-identity --region "${AWS_REGION}" --query Account --output text)"
ECR_REGISTRY="${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"

if [[ -z "${IMAGE_TAG}" ]]; then
  if command -v git >/dev/null 2>&1 && git -C "${REPO_ROOT}" rev-parse --short HEAD >/dev/null 2>&1; then
    IMAGE_TAG="$(git -C "${REPO_ROOT}" rev-parse --short HEAD)"
  else
    IMAGE_TAG="$(date -u +%Y%m%d%H%M%S)"
  fi
fi

AUTH_PROVIDER="${AUTH_PROVIDER:-google}"
if [[ "${BOOTSTRAP_ONLY}" != "true" ]]; then
  missing=()
  [[ -n "${APP_BASE_URL:-}" ]] || missing+=("APP_BASE_URL")
  [[ -n "${CERTIFICATE_ARN:-}" ]] || missing+=("CERTIFICATE_ARN")
  [[ -n "${SESSION_SECRET_ARN:-}" ]] || missing+=("SESSION_SECRET_ARN")
  [[ -n "${TAI_WEBHOOK_SECRET_ARN:-}" ]] || missing+=("TAI_WEBHOOK_SECRET_ARN")
  case "${AUTH_PROVIDER}" in
    google)
      [[ -n "${GOOGLE_CLIENT_ID:-}" ]] || missing+=("GOOGLE_CLIENT_ID")
      [[ -n "${GOOGLE_CLIENT_SECRET_ARN:-}" ]] || missing+=("GOOGLE_CLIENT_SECRET_ARN")
      ;;
    workos)
      [[ -n "${WORKOS_CLIENT_ID:-}" ]] || missing+=("WORKOS_CLIENT_ID")
      ;;
    *)
      echo "Error: AUTH_PROVIDER must be 'google' or 'workos' (got '${AUTH_PROVIDER}')." >&2
      exit 1
      ;;
  esac

  if [[ ${#missing[@]} -gt 0 ]]; then
    echo "Error: Missing required deployment env var(s): ${missing[*]}" >&2
    echo "Run with --bootstrap-only first if you only want to create the ECR repository." >&2
    exit 1
  fi
fi

add_param_if_set() {
  local cf_key="$1"
  local value="${2:-}"
  if [[ -n "${value}" ]]; then
    CF_PARAMS+=("${cf_key}=${value}")
  fi
}

echo "Step 1/4: Ensuring the ECR repository exists in stack '${STACK_NAME}' (${AWS_REGION})..."
if ! aws cloudformation describe-stacks --region "${AWS_REGION}" --stack-name "${STACK_NAME}" >/dev/null 2>&1; then
  aws cloudformation deploy \
    --region "${AWS_REGION}" \
    --stack-name "${STACK_NAME}" \
    --template-file "${TEMPLATE_FILE}" \
    --capabilities CAPABILITY_IAM \
    --no-fail-on-empty-changeset \
    --parameter-overrides \
      "DeployService=false" \
      "ServiceName=${SERVICE_NAME}" \
      "EcrRepositoryName=${ECR_REPO_NAME}"
fi
# An existing stack is left alone here: redeploying it with DeployService=false would delete the running service.

ECR_REPO_URI="$(aws cloudformation describe-stacks \
  --region "${AWS_REGION}" \
  --stack-name "${STACK_NAME}" \
  --query "Stacks[0].Outputs[?OutputKey=='EcrRepositoryUri'].OutputValue" \
  --output text)"

if [[ -z "${ECR_REPO_URI}" || "${ECR_REPO_URI}" == "None" ]]; then
  echo "Error: Could not resolve EcrRepositoryUri output from stack '${STACK_NAME}'." >&2
  exit 1
fi

if [[ "${BOOTSTRAP_ONLY}" == "true" ]]; then
  echo "Bootstrap complete. ECR repository URI: ${ECR_REPO_URI}"
  exit 0
fi

IMAGE_URI="${ECR_REPO_URI}:${IMAGE_TAG}"

echo "Step 2/4: Authenticating Docker to Amazon ECR (${ECR_REGISTRY})..."
aws ecr get-login-password --region "${AWS_REGION}" | docker login --username AWS --password-stdin "${ECR_REGISTRY}"

echo "Step 3/4: Building linux/amd64 image and pushing ${IMAGE_URI}..."
docker build --platform linux/amd64 -t "${IMAGE_URI}" -f "${REPO_ROOT}/Dockerfile" "${REPO_ROOT}"
docker push "${IMAGE_URI}"

echo "Step 4/4: Deploying ECS stack '${STACK_NAME}' with image tag '${IMAGE_TAG}'..."
CF_PARAMS=(
  "DeployService=true"
  "ServiceName=${SERVICE_NAME}"
  "EcrRepositoryName=${ECR_REPO_NAME}"
  "ImageTag=${IMAGE_TAG}"
  "AuthProvider=${AUTH_PROVIDER}"
)

add_param_if_set "Cpu" "${TASK_CPU:-}"
add_param_if_set "Memory" "${TASK_MEMORY:-}"
add_param_if_set "AppBaseUrl" "${APP_BASE_URL:-}"
add_param_if_set "CertificateArn" "${CERTIFICATE_ARN:-}"
add_param_if_set "GoogleClientId" "${GOOGLE_CLIENT_ID:-}"
add_param_if_set "WorkosClientId" "${WORKOS_CLIENT_ID:-}"
add_param_if_set "GmailFreightToolkitOauthClientIds" "${GMAIL_FREIGHT_TOOLKIT_OAUTH_CLIENT_IDS:-}"
add_param_if_set "AllowedStaffEmails" "${ALLOWED_STAFF_EMAILS:-}"
add_param_if_set "SupabaseUrl" "${SUPABASE_URL:-}"
add_param_if_set "TaiBaseUrl" "${TAI_BASE_URL:-}"
# Always passed, so an unset variable turns writes off even if the stack had them on.
add_param_if_set "AllowLiveTaiWrites" "${ALLOW_LIVE_TAI_WRITES:-false}"
add_param_if_set "TaiWritebackEnabled" "${TAI_WRITEBACK_ENABLED:-false}"
add_param_if_set "BillingTaiWriteEnabled" "${BILLING_TAI_WRITE_ENABLED:-false}"
add_param_if_set "TaiAddressBookSaveEnabled" "${TAI_ADDRESS_BOOK_SAVE_ENABLED:-false}"
add_param_if_set "TaiWritebackPollerEnabled" "${TAI_WRITEBACK_POLLER_ENABLED:-false}"
add_param_if_set "TaiWritebackPollerScope" "${TAI_WRITEBACK_POLLER_SCOPE:-}"
add_param_if_set "PfdBaseUrl" "${PFD_BASE_URL:-}"
add_param_if_set "PfdGatewayTimeoutMs" "${PFD_GATEWAY_TIMEOUT_MS:-}"
add_param_if_set "TeeWebhookUrl" "${TEE_WEBHOOK_URL:-}"
add_param_if_set "SupabaseServiceRoleKeySecretArn" "${SUPABASE_SERVICE_ROLE_KEY_ARN:-}"
add_param_if_set "SessionSecretArn" "${SESSION_SECRET_ARN:-}"
add_param_if_set "GoogleClientSecretArn" "${GOOGLE_CLIENT_SECRET_ARN:-}"
add_param_if_set "WorkosApiKeySecretArn" "${WORKOS_API_KEY_ARN:-}"
add_param_if_set "TaiWebhookSecretArn" "${TAI_WEBHOOK_SECRET_ARN:-}"
add_param_if_set "PfdGatewayTokenSecretArn" "${PFD_GATEWAY_TOKEN_ARN:-}"
add_param_if_set "GoogleMapsApiKeySecretArn" "${GOOGLE_MAPS_API_KEY_ARN:-}"
add_param_if_set "OpenAiApiKeySecretArn" "${OPENAI_API_KEY_ARN:-}"
add_param_if_set "GeminiApiKeySecretArn" "${GEMINI_API_KEY_ARN:-}"

aws cloudformation deploy \
  --region "${AWS_REGION}" \
  --stack-name "${STACK_NAME}" \
  --template-file "${TEMPLATE_FILE}" \
  --capabilities CAPABILITY_IAM \
  --no-fail-on-empty-changeset \
  --parameter-overrides "${CF_PARAMS[@]}"

stack_output() {
  aws cloudformation describe-stacks --region "${AWS_REGION}" --stack-name "${STACK_NAME}" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}
SERVICE_URL="$(stack_output ServiceUrl)"
LB_DNS="$(stack_output LoadBalancerDnsName)"

cat <<EOF

Deployment complete.
  Stack:         ${STACK_NAME} (${AWS_REGION})
  Image:         ${IMAGE_URI}
  App URL:       ${SERVICE_URL}
  Load balancer: ${LB_DNS}

Next steps:
  1. First deploy only: point the app hostname at ${LB_DNS} (CNAME, or a Route 53 alias).
  2. Check it: curl -fsS "${SERVICE_URL}/healthz"
  3. Add the sign-in redirect URI:
     - Google: ${SERVICE_URL}/auth/google/callback
     - WorkOS: ${SERVICE_URL}/auth/workos/callback
  4. The Gmail extension and TAI webhooks still point at Fly. See infra/aws/README.md before moving them.
EOF
