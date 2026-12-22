# Platform Master DB (`platform_master_db`)

A multi-tenant SaaS backend built on a **Control Plane / Data Plane** architecture, designed to run on **$0 infrastructure**: one Render Free web service and two Supabase Free projects.

## Contents

- [Platform Master DB (`platform_master_db`)](#platform-master-db-platform_master_db)
  - [Contents](#contents)
  - [Architecture](#architecture)
  - [Design Decisions](#design-decisions)
  - [Tech Stack](#tech-stack)
  - [Key Paths](#key-paths)
  - [Getting Started](#getting-started)
    - [1. Prerequisites](#1-prerequisites)
    - [2. Install dependencies](#2-install-dependencies)
    - [3. Configure environment variables](#3-configure-environment-variables)
    - [4. Run database migrations](#4-run-database-migrations)
    - [5. Create the first admin and tenant](#5-create-the-first-admin-and-tenant)
    - [6. Start the development server](#6-start-the-development-server)
  - [Available Scripts](#available-scripts)
  - [Free-Tier Limits](#free-tier-limits)

## Architecture

Three entry points share one core (vault, router and tenant services), which resolves the tenant, decrypts its database credentials at runtime and routes queries.

```text
┌─────────────────────┐   ┌─────────────────────┐   ┌─────────────────────┐
│     Express API     │   │  CLI & Terminal UI  │   │   Keep-Alive Job    │
│ Render free, tenants│   │ Local, super admin  │   │ GitHub Actions, 1/d │
└──────────┬──────────┘   └──────────┬──────────┘   └──────────┬──────────┘
           └─────────────────────────┼─────────────────────────┘
                                     ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                               Shared Core                               │
│        AES-256-GCM Encryption Vault · Connection Router · Services      │
└──────────┬─────────────────────────┬─────────────────────────┬──────────┘
           ▼                         ▼                         ▼ (later)
┌─────────────────────┐   ┌─────────────────────┐   ┌─────────────────────┐
│ Control Plane       │   │ Data Pool           │   │ Silo Projects       │
│ Tenants, encrypted  │   │ All POOL tenants,   │   │ 1 DB per tenant     │
│ URLs, users, audits │   │ scoped by tenant_id │   │ (not in $0 build)   │
└─────────────────────┘   └─────────────────────┘   └─────────────────────┘
```

## Design Decisions

These apply to Milestone 1, the $0 build.

| Concern | Decision | Rationale |
| --- | --- | --- |
| Tenant resolution | `X-Tenant-Slug` header | No custom domain needed for wildcard subdomains during build and demo. |
| Authentication | 1-hour JWT (httpOnly cookie for browsers, Bearer header for API clients) | Stateless, with no session store. The token's tenant claim must match the request's tenant. |
| Hosting | Render Free web service | No cost and no credit card. Spins down when idle. |
| Database keep-alive | Daily GitHub Actions cron (`keepalive.yml`) | Prevents Supabase auto-pause within free private-repo minutes. |
| Credential security | AES-256-GCM vault (`ENCRYPTION_KEY`) | Tenant database URLs are encrypted at rest with random 12-byte IVs, bound to `tenantId` as AAD. |
| Supabase lockdown | Data API (`/rest/v1/`) disabled, SSL enforced | No anon-key REST access. All traffic goes to Postgres over TLS verified against the Supabase CA. |
| Connection pooling | Supavisor ports 6543 and 5432 | The app uses transaction mode (6543). Migrations use session mode (5432). |

## Tech Stack

| Layer | Tools |
| --- | --- |
| Runtime and language | Node.js (native ESM), TypeScript (`nodenext`), tsx |
| Web | Express 5, cookie-parser, express-rate-limit |
| Database | PostgreSQL (Supabase), Drizzle ORM, Drizzle Kit, node-postgres (`pg`) |
| Security and validation | Node `crypto` (AES-256-GCM, HMAC-SHA256), jose, @node-rs/argon2, Zod v4 |
| Caching and CLI | lru-cache, @clack/prompts |

## Key Paths

| Path | Purpose |
| --- | --- |
| `src/server.ts` | API entry point |
| `src/db/control/schema.ts` | Control Plane schema |
| `src/db/data/schema.ts` | Data Plane schema |
| `certs/supabase-ca.crt` | Supabase CA certificate |
| `.github/workflows/keepalive.yml` | Daily database ping |
| `.env.example` | Environment variable template |

## Getting Started

### 1. Prerequisites

- Node.js v20 or later
- Two Supabase Free projects: `platform-control-plane` and `platform-data-pool`

In **both** Supabase projects:

1. Disable the Data API (**Integrations → Data API → Overview → Enable Data API: off**).
2. Enforce SSL (**Project Settings → Database → SSL Configuration → Enforce SSL**).
3. Download the SSL certificate (`prod-ca-2021.crt`) and save it as `certs/supabase-ca.crt`.

### 2. Install dependencies

```bash
npm install
```

### 3. Configure environment variables

```bash
cp .env.example .env
```

Generate the two secrets:

```bash
openssl rand -hex 32      # ENCRYPTION_KEY
openssl rand -base64 48   # JWT_SECRET
```

Then fill in `.env`. Copy the pooler connection strings from each project's **Connect** panel.

```env
NODE_ENV=development
PORT=3000
ROOT_DOMAIN=localhost
ALLOW_TENANT_HEADER=true

ENCRYPTION_KEY=<32-byte key, hex or base64>
JWT_SECRET=<random string, at least 32 characters>

# platform-control-plane
CONTROL_DATABASE_URL=postgresql://postgres.<control-ref>:<password>@<pooler-host>:6543/postgres
CONTROL_MIGRATION_URL=postgresql://postgres.<control-ref>:<password>@<pooler-host>:5432/postgres

# platform-data-pool
POOL_DATABASE_URL=postgresql://postgres.<pool-ref>:<password>@<pooler-host>:6543/postgres
POOL_MIGRATION_URL=postgresql://postgres.<pool-ref>:<password>@<pooler-host>:5432/postgres
```

> [!IMPORTANT]
> - Do **not** append `?sslmode=...` to the URLs.
> - Back up `ENCRYPTION_KEY` in a password manager. If you lose it, the rows in `tenant_connections` cannot be decrypted.
> - Never commit `.env`.

### 4. Run database migrations

Control Plane:

```bash
npm run db:control:generate
npm run db:control:migrate
```

Data Plane:

```bash
npm run db:data:generate
npm run cli:tenant:migrate
```

### 5. Create the first admin and tenant

```bash
npm run cli:admin:create
npm run cli:tenant:create
```

### 6. Start the development server

```bash
npm run dev
```

The API listens on `PORT` (3000 above). Send the `X-Tenant-Slug` header to identify the tenant.

## Available Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Start the API in watch mode |
| `npm run start` | Start the API in production mode |
| `npm run typecheck` | Type-check with `tsc --noEmit` |
| `npm run db:control:generate` | Generate Control Plane SQL migrations |
| `npm run db:control:migrate` | Apply them to `CONTROL_MIGRATION_URL` |
| `npm run db:data:generate` | Generate Data Plane SQL migrations |
| `npm run cli:tenant:migrate` | Apply Data Plane migrations to tenant databases |
| `npm run cli:admin:create` | Create a super-admin in `global_users` |
| `npm run cli:tenant:create` | Provision a tenant and store its encrypted database URL |
| `npm run cli:keepalive` | Ping the Control Plane and Data Pool |
| `npm run admin` | Open the interactive terminal admin UI |

## Free-Tier Limits

- **All tenants are `POOL` in Milestone 1.** Supabase Free allows two active projects, so every tenant lives in `platform-data-pool`. The `SILO` enum value stays in the schema for future paid tiers.
- **Render cold starts.** The service spins down after 15 minutes without traffic. The next request can take 45–60 seconds.
- **Supabase auto-pause.** Add `CONTROL_DATABASE_URL`, `POOL_DATABASE_URL` and `ENCRYPTION_KEY` as GitHub Actions secrets so the keep-alive workflow can run daily.
