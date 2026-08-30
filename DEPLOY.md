# Deploying GoPickleAPI to Google Cloud Run

The API runs as a container on [Cloud Run](https://cloud.google.com/run),
Google's serverless container platform, using the existing `Dockerfile`.
Cloud Run **scales to zero** when idle — Google's Always-Free tier covers this
app's usage on an ongoing basis, at the cost of a 1–5s cold start after a
quiet period (an earlier attempt to use Koyeb was abandoned when their
self-serve platform became unavailable following their acquisition by
Mistral).

## Why migrations run separately from the server

Because Cloud Run scales to zero, the old "re-migrate every org schema on
every boot" approach (used when this ran on an always-on host) would rerun on
every cold start and get slower as more orgs are added. Schema setup now lives
in `scripts/migrate.ts` (`npm run migrate`) — run it **once, locally, after
any deploy that changes the schema** (new tables/columns), not on every start.
A new org still provisions its own schema at creation time (`POST /orgs`
calls `initDb` directly), so this is only needed to propagate schema changes
to *already-registered* orgs.

## One-time setup

```bash
brew install --cask google-cloud-sdk   # or already installed
gcloud auth login                       # opens a browser
```

Cloud Run's free tier still requires a **billing account** linked to the
project (Google won't charge for usage within the free limits, but project
creation needs a payment method on file). Check you have one:

```bash
gcloud billing accounts list
```

Create the project and link billing (skip if reusing an existing project):

```bash
gcloud projects create gopickle-api-<your-suffix> --name="GoPickle API"
gcloud config set project gopickle-api-<your-suffix>
gcloud billing projects link gopickle-api-<your-suffix> \
  --billing-account=<your-billing-account-id>
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com
```

## Deploy

Build the env-vars file once (never commit it — it holds real secrets):

```yaml
# /tmp/cloudrun_env.yaml
DB_HOST: "aws-1-us-west-2.pooler.supabase.com"
DB_PORT: "6543"
DB_NAME: "postgres"
DB_USER: "postgres.qggxrnrbnzwtavsapovi"
DB_SCHEMA: "GoPickle"
DB_PASSWORD: "<supabase-db-password>"
JWT_SECRET: "<openssl rand -hex 32>"
SUPER_ADMIN_EMAIL: "you@example.com"
SUPER_ADMIN_PASSWORD: "<initial-super-admin-password>"
```

```bash
gcloud run deploy gopickle-api \
  --source . \
  --region=us-west1 \
  --allow-unauthenticated \
  --port=8000 \
  --min-instances=0 \
  --max-instances=3 \
  --env-vars-file=/tmp/cloudrun_env.yaml
```

`--source .` builds the `Dockerfile` via Cloud Build automatically — no
manual image push needed. `us-west1` (Oregon) is picked to stay close to the
Supabase pooler in `us-west-2`, and is one of Cloud Run's free-tier-eligible
regions (alongside `us-central1` and `us-east1`).

The command prints a **Service URL** like
`https://gopickle-api-<hash>.us-west1.run.app` — that's what `web/.env.production`
and the Cloudflare Pages `VITE_API_BASE` variable should point at.

## Run migrations

After the *first* deploy, and after any later deploy that changes the schema:

```bash
npm run migrate
```

This runs from your machine (needs `.env` configured), against the same
Supabase database Cloud Run connects to — it does not need to run inside the
container.

## Verify

```bash
curl https://<service-url>/health                      # {"ok":true,...}
curl https://<service-url>/orgs/gopickle/branding       # real org data
```

## Redeploying

Re-run the same `gcloud run deploy` command — Cloud Build rebuilds from the
current source and creates a new revision. Follow with `npm run migrate` if
the schema changed.

## Notes

- `min-instances=0` is what keeps this free; a cold start after idle costs
  1–5s. Raise it to `1` if you want an always-warm instance instead — that
  moves the app off the free tier onto Cloud Run's regular per-vCPU-second
  pricing (roughly the same ballpark as Koyeb's paid tiers).
- The container listens on `0.0.0.0:$PORT` and drains on `SIGTERM`, so Cloud
  Run revision swaps don't drop in-flight requests.
- `--env-vars-file` bakes secrets into the Cloud Run service config in
  plaintext (visible to anyone with read access to the service). For
  stronger isolation, move `DB_PASSWORD`, `JWT_SECRET`, and
  `SUPER_ADMIN_PASSWORD` into [Secret
  Manager](https://cloud.google.com/secret-manager) and reference them with
  `--set-secrets` instead — not done here to keep the setup in one step, but
  worth doing before this holds real user data at scale.
