#!/usr/bin/env bash
#
# Deploy the Ecohomely API to Cloud Run on the DEV project.
#
#   bash services/api/deploy-dev.sh
#
# Run from the repository root. Idempotent — safe to re-run.
#
# PREREQUISITE: the account running this needs IAM on ecohomely-dev-4e198.
# As of 2026-11-16 kalliravikiran@gmail.com has none and cannot even describe
# the project, so this will fail at the first step until that is granted.
# See STAGE-2-IDENTITY-STATUS.md for the exact roles.

set -euo pipefail

PROJECT="${PROJECT:-ecohomely-dev-4e198}"
REGION="${REGION:-asia-south1}"     # same region as Firestore - cross-region
                                    # adds a round trip to every database call
SERVICE="${SERVICE:-ecohomely-api}"
REPO="${REPO:-ecohomely}"
IMAGE="${REGION}-docker.pkg.dev/${PROJECT}/${REPO}/api"

echo "project : ${PROJECT}"
echo "region  : ${REGION}"
echo "service : ${SERVICE}"
echo

# --- 0. sanity: are we allowed anywhere near this project? -------------------
if ! gcloud projects describe "${PROJECT}" >/dev/null 2>&1; then
  echo "ERROR: no access to ${PROJECT}."
  echo "       Ask an owner of the dev project to grant your account:"
  echo "         roles/run.admin"
  echo "         roles/artifactregistry.admin"
  echo "         roles/cloudbuild.builds.editor"
  echo "         roles/iam.serviceAccountUser"
  echo "         roles/serviceusage.serviceUsageAdmin   (to enable the APIs once)"
  exit 1
fi

# --- 1. APIs ------------------------------------------------------------------
echo "==> enabling required APIs"
gcloud services enable \
  run.googleapis.com \
  artifactregistry.googleapis.com \
  cloudbuild.googleapis.com \
  secretmanager.googleapis.com \
  --project="${PROJECT}"

# --- 2. image repository ------------------------------------------------------
if ! gcloud artifacts repositories describe "${REPO}" \
      --location="${REGION}" --project="${PROJECT}" >/dev/null 2>&1; then
  echo "==> creating Artifact Registry repository"
  gcloud artifacts repositories create "${REPO}" \
    --repository-format=docker \
    --location="${REGION}" \
    --description="Ecohomely service images" \
    --project="${PROJECT}"
fi

# --- 3. build -----------------------------------------------------------------
# Built by Cloud Build, so no local Docker daemon is needed.
TAG="$(date -u +%Y%m%d-%H%M%S)"
echo "==> building ${IMAGE}:${TAG}"
gcloud builds submit \
  --project="${PROJECT}" \
  --region="${REGION}" \
  --tag "${IMAGE}:${TAG}" \
  --gcs-source-staging-dir="gs://${PROJECT}_cloudbuild/source" \
  .

# --- 4. deploy ----------------------------------------------------------------
# Identity is NOT configured here on purpose. Without MSG91 and Redis the API
# mounts /v1/health and /v1/ready and simply does not expose auth routes — it
# never falls back to in-memory fakes. Add the secrets below to turn it on.
echo "==> deploying to Cloud Run"
gcloud run deploy "${SERVICE}" \
  --project="${PROJECT}" \
  --region="${REGION}" \
  --image "${IMAGE}:${TAG}" \
  --platform=managed \
  --port=8080 \
  --cpu=1 \
  --memory=512Mi \
  --min-instances=0 \
  --max-instances=4 \
  --timeout=30s \
  --concurrency=80 \
  --set-env-vars="APP_ENV=dev,LOG_LEVEL=info,SERVICE_VERSION=${TAG},FIREBASE_PROJECT_ID=${PROJECT},GCP_PROJECT_ID=${PROJECT}" \
  --set-env-vars="CORS_ORIGINS=http://localhost:5173" \
  --allow-unauthenticated

# --allow-unauthenticated is correct for a public API: authentication is the
# API's own job via bearer tokens, not Cloud Run IAM. It is NOT correct for the
# legacy admin `app` function, whose empty invoker policy is the only thing
# currently keeping its 40 unauthenticated routes off the public internet.

URL="$(gcloud run services describe "${SERVICE}" \
        --project="${PROJECT}" --region="${REGION}" --format='value(status.url)')"

echo
echo "deployed: ${URL}"
echo
echo "==> verifying"
curl -fsS "${URL}/v1/health" && echo
curl -fsS "${URL}/v1/ready"  && echo

cat <<'NOTES'

Identity routes are NOT mounted in this deployment.
`GET /v1/auth/*` returns 404 until these exist:

  JWT_SECRET          Secret Manager. 32+ chars:
                        node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
  MSG91_AUTH_KEY      Server-side key. Do NOT reuse the token from the app
  MSG91_TEMPLATE_ID   bundles - treat that one as already public (finding F3)
  REDIS_URL           Memorystore instance, same region and VPC

Then redeploy with:

  gcloud run services update ecohomely-api \
    --project=ecohomely-dev-4e198 --region=asia-south1 \
    --set-secrets=JWT_SECRET=jwt-secret:latest,MSG91_AUTH_KEY=msg91-auth-key:latest \
    --set-env-vars=MSG91_TEMPLATE_ID=...,REDIS_URL=redis://10.x.x.x:6379 \
    --vpc-connector=<connector>

Memorystore is private, so Cloud Run needs a Serverless VPC Access connector
to reach it.
NOTES
