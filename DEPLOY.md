# Deploying GoPickleAPI to Koyeb

The API runs as an always-on container on [Koyeb](https://www.koyeb.com)'s free
instance. `Dockerfile` builds TypeScript in one stage and ships only `dist/`
plus production dependencies in the runtime stage.

## Free instance constraints

- **One** free instance per organization: 0.1 vCPU, 512 MB RAM, 2 GB SSD.
- Regions limited to **Washington, D.C. (`was`)** or **Frankfurt (`fra`)**.
  Use `was` — the Supabase pooler is in `us-west-2`, so a US region keeps
  per-query round trips much lower than Frankfurt.
- Scales to zero after **1 hour without traffic**; the next request pays a
  1–5 s cold start. This cannot be disabled on the free instance. (Still far
  better than Render free's ~50 s spin-up.)

## One-time setup

Install and authenticate the CLI:

```bash
brew install koyeb/tap/koyeb
koyeb login
```

## Create the service

Replace `<db-password>` with the Supabase password from your local `.env`.

```bash
koyeb app create gopickle-api

koyeb service create api \
  --app gopickle-api \
  --git github.com/adari2007/GoPickleAPI \
  --git-branch main \
  --git-builder docker \
  --git-docker-dockerfile Dockerfile \
  --instance-type free \
  --regions was \
  --ports 8000:http \
  --routes /:8000 \
  --checks 8000:http:/health \
  --env PORT=8000 \
  --env DB_HOST=aws-1-us-west-2.pooler.supabase.com \
  --env DB_PORT=6543 \
  --env DB_NAME=postgres \
  --env DB_USER=postgres.qggxrnrbnzwtavsapovi \
  --env DB_SCHEMA=GoPickle \
  --env DB_PASSWORD=@DB_PASSWORD \
  --env JWT_SECRET=@JWT_SECRET \
  --env SUPER_ADMIN_EMAIL=adari.tarun@gmail.com \
  --env SUPER_ADMIN_PASSWORD=@SUPER_ADMIN_PASSWORD
```

`@DB_PASSWORD` references a Koyeb secret rather than putting the password in
your shell history. Create it first:

```bash
koyeb secret create DB_PASSWORD --value '<db-password>'
koyeb secret create JWT_SECRET --value "$(openssl rand -hex 32)"
koyeb secret create SUPER_ADMIN_PASSWORD --value '<initial-super-admin-password>'
```

`SUPER_ADMIN_EMAIL`/`SUPER_ADMIN_PASSWORD` only seed the first platform super
admin — the row lives in the `gopickle_control.super_admins` table and the
password can be changed from the `/super` console afterwards (the seed never
overwrites an existing row).

## Verify

```bash
koyeb service logs api --app gopickle-api          # expect: [db] Schema "GoPickle" and tables ready.
curl https://<service>-<org>.koyeb.app/health      # expect: {"ok":true,"service":"gopickle-api"}
```

Get the public URL with `koyeb app get gopickle-api`.

## Redeploying

Pushes to `main` on GitHub trigger a rebuild automatically. To force one:

```bash
koyeb service redeploy api --app gopickle-api
```

## Notes

- `initDb()` runs its idempotent `CREATE TABLE IF NOT EXISTS` / `ALTER TABLE
  ... ADD COLUMN IF NOT EXISTS` migrations on every boot. Safe to re-run, but it
  adds a second or two to cold starts.
- The container listens on `0.0.0.0:$PORT` and drains on `SIGTERM`, so Koyeb
  redeploys don't drop in-flight requests.
- After the service is live, point the web app at it — see
  `../GoPickle/DEPLOY.md`.
