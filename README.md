# 🚀 AI-Integrated Microservice Management Panel

**&#9654; [Try the interactive demo](https://ardazeybek-dev.github.io/microservice-management-panel/)** &#8212; sign in as each role and watch the authorization bite. Runs entirely in the browser on mock data; the real system needs Docker.

[![CI](https://github.com/ardazeybek-dev/microservice-management-panel/actions/workflows/ci.yml/badge.svg)](https://github.com/ardazeybek-dev/microservice-management-panel/actions/workflows/ci.yml)

A Next.js and Express panel where services talk over RabbitMQ, permissions live in PostgreSQL and are
checked on every request, and an assistant answers questions only from the documents you give it.

Three parts worth opening first:

- **Measured retrieval.** 48 labelled questions compare vector, keyword and hybrid
  search, and CI fails if the offline score drops. Hybrid lost to plain vector search once the embeddings were semantic,
  so the default follows the numbers. [How it was measured](#measuring-retrieval)
- **Permissions enforced by the server.** A locked card still sends its request and shows the server's `403`.
- **Rolling restarts without lost requests.** CI deploys to a throwaway Kubernetes cluster, restarts the API under
  traffic and fails if a single request is dropped.

## 🛠 Tech Stack

| Layer          | Technology                             |
|----------------|----------------------------------------|
| Frontend       | Next.js (React + TailwindCSS)          |
| Backend        | Node.js + Express                      |
| Database       | PostgreSQL (JSONB, triggers, procedures, pgvector) |
| Message Broker | RabbitMQ (async + RPC)                 |
| Cache          | Redis (optional)                       |
| AI             | Google Gemini for answers and file analysis, embeddings from Gemini or a local BGE model |
| Containers     | Docker, Docker Compose & Kubernetes    |

## 🌟 Features

- **Authentication & dynamic RBAC:** JWT + bcrypt login, with permissions stored in
  `role_permissions` rather than hard-coded. Every guarded route resolves the caller's permissions
  from the database on each request, so a Supervisor granting or revoking a permission through
  `PUT /admin/permissions/:roleId` takes effect on the very next call — the user does not need to log
  in again.
- **RabbitMQ + RPC:** `GET /rpc-test` publishes a message to `task_queue` with a `replyTo` queue and a
  `correlationId`, then waits for the consumer's reply — a full request/reply round trip. While the
  database is away a message waits in the queue and is tried again. One that can never be stored moves
  to `task_queue.failed` with the reason in its `x-error` header.
- **PostgreSQL:** Records are stored in a `JSONB` column; an `AFTER INSERT` trigger calls a `plpgsql`
  procedure that writes an audit row automatically.
- **Gemini AI:** An uploaded `.txt` file is summarized by Gemini, with fallback across model versions.
- **Panel bound to the real API:** The Next.js frontend logs in, stores the JWT and reads its
  permissions from `GET /auth/me` — never from the token payload. Each feature card declares the
  permission code it needs; a card the caller cannot use renders locked, with a button that fires the
  request anyway and prints the server's `403`, so the enforcement is visible rather than claimed.
- **Retrieval-augmented answers:** Documents are split into overlapping chunks, embedded, and stored
  in `pgvector`. A question is embedded too, the nearest chunks are retrieved by cosine distance, and
  only those passages are given to the model — which then has to cite them. The retrieved passages
  come back with the answer, because otherwise a reader cannot tell a grounded answer from a fluent
  invention. `POST /documents/search` exposes the retrieval half on its own, so the ranking can be
  inspected directly rather than guessed at through the generated text.
- **Redis caching:** The per-request permission lookup is served from Redis when it is available.
  The interesting part is what the cache must not break — a Supervisor's edit still has to apply to
  the very next request — so `setRolePermissions` drops the role's key *after* the transaction
  commits, and only that role's key. The cache is optional: with no `REDIS_URL` every lookup goes to
  PostgreSQL, and if Redis fails mid-request the read falls through rather than erroring.
- **Docker Compose:** Postgres, RabbitMQ, Redis, the schema migration, backend and frontend start with
  one command, with healthchecks so the backend waits until its dependencies are actually ready.
- **Kubernetes:** `k8s/` runs the same stack with two API replicas, separate readiness and liveness
  checks, a pod disruption budget, non-root containers and a network policy around the data stores.
  CI deploys it to a throwaway [kind](https://kind.sigs.k8s.io) cluster on every push and fails if a
  single request is lost during a rolling restart.

### ⚠️ Current status — what is and isn't implemented

Being explicit so nobody is misled:

| Area | Status |
|---|---|
| RabbitMQ async + RPC | ✅ Implemented (`src/config/rabbitmq.js`, `src/routes/rpc.routes.js`) |
| PostgreSQL JSONB + trigger + procedure | ✅ Implemented (`db/schema.sql`) |
| Gemini document analysis | ✅ Implemented — `.txt` only |
| Docker Compose orchestration | ✅ Implemented |
| Kubernetes manifests | ✅ Implemented — deployed and smoke-tested on kind in CI; PostgreSQL is a single replica without backups |
| Authentication (JWT + bcrypt) | ✅ Implemented |
| Server-enforced dynamic RBAC | ✅ Implemented — permissions live in the database and are checked per request |
| Deactivating an account | ⚠️ Blocks the next login. A token issued before that keeps working until it expires (`JWT_EXPIRES_IN`, 2h by default) |
| Automated tests + CI | ✅ 126 integration tests against a real PostgreSQL, run on Node 20 and 22, twice — with and without the cache |
| Frontend wired to real auth | ✅ Implemented — login, token storage, and permission-gated panels |
| Redis caching | ✅ Implemented — optional, in front of the permission lookup, invalidated on write |
| RAG / embeddings | ✅ Implemented — pgvector store, hybrid search, retrieval eval in CI, cited answers |
| RabbitMQ paths in CI | ✅ The full round trip and a broker restart run in the Kubernetes job; reconnecting is unit-tested, retries and failed messages run against a real broker |

## 📡 API

All routes except `/health`, `/ready` and `/auth/login` require an `Authorization: Bearer <token>` header.
Permission codes are enforced server-side.

Note that `/auth/register` is **not** open self-service. It takes the new user's role from the
request body, so leaving it unauthenticated would let anyone hand themselves a Supervisor account and
rewrite the permission matrix. Creating accounts is an administrative act and sits behind
`users:write`; the first Supervisor is seeded by `npm run setup-db`, and there is deliberately no
bootstrap path through the API.

| Method | Route | Required permission |
|---|---|---|
| `GET` | `/health`, `/ready` | — |
| `POST` | `/auth/login` | — |
| `POST` | `/auth/register` | `users:write` |
| `GET` | `/auth/me` | authenticated |
| `GET` | `/records` | `records:read` |
| `POST` | `/records` | `records:write` |
| `POST` | `/ai-analyze` | `ai:analyze` |
| `GET` | `/rpc-test` | `rpc:execute` |
| `GET` | `/admin/permissions` | `permissions:manage` |
| `PUT` | `/admin/permissions/:roleId` | `permissions:manage` |
| `GET` | `/admin/users` | `users:read` |
| `GET` | `/documents` | `documents:read` |
| `POST` | `/documents` | `documents:write` |
| `DELETE` | `/documents/:id` | `documents:write` |
| `POST` | `/documents/search` | `documents:read` |
| `POST` | `/documents/ask` | `documents:read` |

Default roles: **Supervisor** (all permissions), **School** (read/write/analyze),
**Company** (read/analyze/rpc), **Student** (read/analyze).

Permission codes: `records:read`, `records:write`, `ai:analyze`, `rpc:execute`,
`permissions:manage`, `users:read`, `users:write`, `documents:read`, `documents:write`. They are rows
in the `permissions` table, so a Supervisor edits who holds what at runtime rather than through a
redeploy.

### Embeddings without an API key

`GEMINI_API_KEY` gets `gemini-embedding-001`, asked for 768 dimensions to fit the `vector(768)`
column and renormalised afterwards, since truncating an embedding costs it its unit length.

Without a key the app falls back to a deterministic hashing embedder. Be clear about what that is: it
matches documents that share words, not documents that share meaning — "car" and "automobile" are as
unrelated to it as "car" and "banana". It exists so the pipeline (chunking, storage, cosine search,
ranking, citations) can be exercised in CI and by anyone who clones the repo, and the panel labels it
as a fallback rather than passing it off as semantic search.

Every chunk records the model that embedded it, and searches filter on that. Vectors from different
models occupy unrelated coordinate spaces, so mixing them does not return worse results — it returns
confidently ranked nonsense.

To get real semantic search without a key, run a quantised BGE model on your own CPU:

```bash
npm install --no-save @huggingface/transformers
EMBEDDING_PROVIDER=onnx npm start
```

### Measuring retrieval

`POST /documents/search` takes a `mode`: `vector` (cosine distance), `keyword` (PostgreSQL full-text
search) or `hybrid` (both lists merged with reciprocal rank fusion). `npm run eval` indexes 36 short
documents, asks 48 labelled questions and reports how often the right document came back:

| recall@3 | vector | keyword | hybrid |
|---|---|---|---|
| Offline hashing embedder | 0.44 | 0.50 | **0.56** |
| BGE, semantic | **0.94** | 0.50 | 0.83 |

Hybrid is often recommended as the default. Here it helps only the weak embedder. With a semantic
model it still wins on exact codes such as `E-809` (first place 8 times out of 8, against 7), but
loses more on questions that reword the source, where any chunk sharing an ordinary word gets a vote.
So the default follows the provider: `vector` for a semantic model, `hybrid` for the offline one.
Gemini was not measured, and the set is small and written by hand: rerun it on your own documents
before trusting the numbers. CI fails if the offline hybrid score drops below 0.5.

## 📁 Project structure

```
index.js                    entry point — connects services, starts the server
src/
  app.js                    builds the Express app (exported so tests can drive it)
  config/db.js              PostgreSQL pool
  config/rabbitmq.js        broker connection + task_queue consumer
  config/redis.js           optional cache; every helper degrades to a no-op
  services/embedding.service.js  Gemini, on-device or offline embeddings, same dimensions
  services/document.service.js   chunking, ingestion, vector/keyword/hybrid search
  middleware/auth.js        authenticate() and requirePermission()
  middleware/errorHandler.js
  routes/                   auth · records · ai · rpc · admin
  services/permission.service.js
db/schema.sql               full schema, idempotent
scripts/setup-db.js         applies the schema, seeds the first Supervisor
k8s/                        Kubernetes manifests (Kustomize) and the smoke test CI runs on them
eval/                       retrieval benchmark: labelled questions + recall report
tests/                      integration suite + globalSetup/globalTeardown
frontend/
  src/lib/api.js            fetch wrapper — attaches the token, normalises errors
  src/lib/auth-context.js   session state; permissions come from GET /auth/me
  src/app/login/page.js     login screen
  src/app/page.js           dashboard
  src/components/           Panel (permission gate) · matrix · records · rpc · ai
```

## 🧪 Tests

```bash
npm test              # 119 tests; the 9 cache tests skip without Redis

# Same suite with the cache in front of every permission lookup — 128 tests.
# Use a dedicated database index so a run cannot evict a dev server's entries.
TEST_REDIS_URL=redis://localhost:6379/15 npm test

npm run test:coverage # with a coverage report
```

CI runs both passes on Node 20 and 22. The second one is the real cache test:
if invalidation were wrong, the existing authorization assertions would start
failing rather than some cache-specific assertion.

### After adding a dependency on Windows

Run `npm run lock:refresh`, not just `npm install`.

An incremental `npm install` on Windows drops the wasm32-wasi optional packages
(`@emnapi/*`) from the lock while leaving `@napi-rs/wasm-runtime`'s dependency
on them in place. Windows never installs those, so nothing looks wrong locally
— but on Linux `npm ci` resolves the range, finds no matching entry, and
refuses to install. It fails only in CI, at the very first step. `lock:refresh`
regenerates the lock from scratch and then verifies it with `npm ci --dry-run`.

The suite runs against a **real PostgreSQL instance**, not mocks — the schema, the audit trigger and
the JSONB queries are all genuinely exercised. `tests/globalSetup.js` creates a throwaway
`microservice_panel_test` database, applies `db/schema.sql`, and drops it afterwards. It refuses to
run at all unless the database name ends in `_test`, so a mistyped variable cannot touch real data.

What is covered: registration and login (including bcrypt hashing, timing-safe rejection of unknown
emails, expired and forged tokens), permission enforcement per route, permissions granted and revoked
mid-session on an already-issued token, pagination limits, the audit trigger, upload validation, and
the error handler not leaking internals. Three tests specifically pin the registration route shut: an
anonymous caller gets 401, a Student registering anyone gets 403, and a Student cannot mint a
Supervisor — each asserting the row was never created, not merely that the status code was right.

The queue tests (`tests/broker.test.js`) empty `task_queue`, so they run only against a broker you offer
them: `TEST_RABBITMQ_URL=amqp://localhost npm test`. CI does that on every push.

## ⚙️ Setup

### Option A — Docker (recommended)

1. Docker and Docker Compose must be installed.
2. Copy `.env.example` to `.env`. Set `JWT_SECRET`, and `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`
   for the first account. `GEMINI_API_KEY` is optional; clear it if you have none.
3. Start all services:
   ```bash
   docker-compose up --build
   ```
4. Services:
   - Frontend: http://localhost:3000
   - Backend API: http://localhost:3006
   - RabbitMQ panel: http://localhost:15672 (user/password: `guest` / `guest`)

### Option B — Kubernetes

Needs Docker, `kubectl` and [kind](https://kind.sigs.k8s.io) (or any other cluster that can see the
images).

```bash
kind create cluster --name panel
docker build -t panel-backend:dev . && docker build -t panel-frontend:dev frontend
kind load docker-image panel-backend:dev panel-frontend:dev --name panel

kubectl apply -f k8s/namespace.yaml
kubectl -n panel create secret generic panel-secrets \
  --from-literal=DB_PASSWORD="$(openssl rand -hex 16)" \
  --from-literal=JWT_SECRET="$(openssl rand -hex 32)" \
  --from-literal=SEED_ADMIN_EMAIL=admin@example.com \
  --from-literal=SEED_ADMIN_PASSWORD=choose-a-password
kubectl apply -k k8s

kubectl -n panel rollout status deploy/backend
kubectl -n panel port-forward svc/backend 3006 &
kubectl -n panel port-forward svc/frontend 3000
```

- `GET /ready` checks the database and the schema, `GET /health` only the process. A database outage
  therefore takes the pods out of the Service without restarting them.
- `k8s/smoke.sh` is what CI runs: sign-in, a RabbitMQ round trip, document search, a rolling restart
  under load, replacing the broker, and the network policy.

### Option C — Local development

**Backend:**
```bash
# Prepare the .env file
cp .env.example .env        # Windows: copy .env.example .env
# Fill in .env: DB details, GEMINI_API_KEY, and a JWT_SECRET.
# The server refuses to start without JWT_SECRET. Generate one with:
#   node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
# Set SEED_ADMIN_EMAIL / SEED_ADMIN_PASSWORD to create the first Supervisor.

npm install
npm run setup-db            # applies db/schema.sql, seeds the first Supervisor
npm start                   # backend at http://localhost:3006
```

**Frontend:**
```bash
cd frontend
cp .env.example .env.local  # set NEXT_PUBLIC_API_URL if needed
npm install
npm run dev                 # http://localhost:3000
```

> You need to run PostgreSQL, RabbitMQ and (optionally) Redis separately for local development, or
> just start them from Docker: `docker-compose up -d postgres_db rabbitmq redis`.
>
> Leaving `REDIS_URL` blank is fine — the server says so at boot and reads permissions straight from
> PostgreSQL.
>
> `NEXT_PUBLIC_API_URL` and the backend's `PORT` are read independently and will not agree on their
> own — if you move the backend off 3006, change both.

### Signing in the first time

`npm run setup-db` creates one Supervisor from `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD`; sign in
with those. Everyone else is created from that account, since `/auth/register` requires
`users:write`:

```bash
curl -X POST http://localhost:3006/auth/register \
  -H "Authorization: Bearer <supervisor-token>" \
  -H "Content-Type: application/json" \
  -d '{"email":"student@example.com","password":"at-least-8-chars","role":"Student"}'
```

Grab `<supervisor-token>` from the `token` field of `POST /auth/login`.

## 🔐 Security / Environment Variables

Secrets (`GEMINI_API_KEY`, DB password) are no longer hard-coded; they are read from `.env`, which is
not committed to git. See `.env.example` and `frontend/.env.example` for sample values.

## 🗄️ Database

- `db/schema.sql` is the source of truth for the schema, trigger and procedure. `npm run setup-db`
  (`scripts/setup-db.js`) applies it and then seeds the first Supervisor from `SEED_ADMIN_*`. Every
  statement is idempotent, so re-running it never clobbers a Supervisor's runtime permission edits.
- `db/seed.sql` is the original schema from the first version of the project, kept for reference
  only — do not run it. Its table names are still the Turkish ones used before the rename
  (`genel_veriler` → `records`, `sistem_loglari` → `audit_logs`); the file header maps them all.

## 👥 Contributors

See `CONTRIBUTORS.md`.
