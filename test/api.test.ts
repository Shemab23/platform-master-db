import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Server } from "node:http";
import { eq, inArray } from "drizzle-orm";
import { app } from "../src/app.js";
import { hashPassword } from "../src/auth/password.js";
import { controlDb, controlPool } from "../src/db/control/client.js";
import {
  globalUsers,
  platformAuditLogs,
  tenants,
} from "../src/db/control/schema.js";
import { projects } from "../src/db/data/schema.js";
import { closeAllTenantPools, getTenantDb } from "../src/db/router.js";
import { env } from "../src/config/env.js";
import { createTenant, setStatus } from "../src/services/tenants.js";

let server: Server;
let baseUrl = "";

const runId = Date.now().toString(36);
const acmeSlug = `test-acme-${runId}`;
const globexSlug = `test-globex-${runId}`;
const acmeEmail = `owner@${acmeSlug}.test`;
const testPassword = "TestPassword123!";

let acmeTenantId = "";
let globexTenantId = "";
let acmeUserId = "";
let acmeToken = "";

before(async () => {
  // 1. Provision two isolated POOL test tenants
  const acme = await createTenant({
    slug: acmeSlug,
    name: "Test Acme Corp",
    dbUrl: env.POOL_DATABASE_URL,
    planTier: "POOL",
    featureFlags: { inventory: true, billing: false },
    actor: "test:suite",
  });
  acmeTenantId = acme.id;

  const globex = await createTenant({
    slug: globexSlug,
    name: "Test Globex Inc",
    dbUrl: env.POOL_DATABASE_URL,
    planTier: "POOL",
    featureFlags: { inventory: true, billing: true },
    actor: "test:suite",
  });
  globexTenantId = globex.id;

  // 2. Create a user belonging to Acme
  const passwordHash = await hashPassword(testPassword);
  const [user] = await controlDb
    .insert(globalUsers)
    .values({
      email: acmeEmail,
      passwordHash,
      defaultTenantId: acmeTenantId,
      isSuperAdmin: false,
    })
    .returning();
  assert.ok(user);
  acmeUserId = user.id;

  // 3. Seed one project row per tenant in the shared data pool
  const acmeDb = await getTenantDb(acmeTenantId);
  await acmeDb.insert(projects).values([
    { tenantId: acmeTenantId, name: "Acme Secret Project" },
    { tenantId: globexTenantId, name: "Globex Secret Project" },
  ]);

  // 4. Start Express on an ephemeral OS port
  await new Promise<void>((resolve) => {
    server = app.listen(0, () => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        baseUrl = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
});

after(async () => {
  // Clean up test data from Data Pool and Control Plane
  if (acmeTenantId && globexTenantId) {
    try {
      // Ensure active briefly if needed to open pool for cleanup
      await setStatus(acmeTenantId, "ACTIVE", "test:cleanup");
      const db = await getTenantDb(acmeTenantId);
      await db
        .delete(projects)
        .where(inArray(projects.tenantId, [acmeTenantId, globexTenantId]));
    } catch {
      // Ignore cleanup errors if data table wasn't touched
    }
  }

  if (acmeUserId) {
    await controlDb.delete(globalUsers).where(eq(globalUsers.id, acmeUserId));
  }

  if (acmeTenantId || globexTenantId) {
    const ids = [acmeTenantId, globexTenantId].filter(Boolean);
    await controlDb
      .delete(platformAuditLogs)
      .where(inArray(platformAuditLogs.tenantId, ids));
    await controlDb.delete(tenants).where(inArray(tenants.id, ids));
  }

  await new Promise<void>((resolve) => server.close(() => resolve()));
  await closeAllTenantPools();
  await controlPool.end();
});

describe("Milestone 1 Multi-Tenant API Integration", () => {
  test("GET /health returns 200 without tenant header", async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean };
    assert.equal(body.ok, true);
  });

  test("POST /auth/login with X-Tenant-Slug returns JWT and httpOnly session_token cookie", async () => {
    const res = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Tenant-Slug": acmeSlug,
      },
      body: JSON.stringify({
        email: acmeEmail,
        password: testPassword,
      }),
    });

    assert.equal(res.status, 200);

    const setCookie = res.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /session_token=/);
    assert.match(setCookie, /HttpOnly/i);

    const body = (await res.json()) as {
      token: string;
      user: { id: string; email: string; tenantId: string };
    };
    assert.ok(body.token.length > 20);
    assert.equal(body.user.tenantId, acmeTenantId);

    acmeToken = body.token;
  });

  test("GET /me/projects returns only Acme rows", async () => {
    const res = await fetch(`${baseUrl}/me/projects`, {
      headers: {
        "X-Tenant-Slug": acmeSlug,
        Authorization: `Bearer ${acmeToken}`,
      },
    });

    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      projects: Array<{ tenantId: string; name: string }>;
    };

    assert.equal(body.projects.length, 1);
    assert.equal(body.projects[0]?.name, "Acme Secret Project");
    assert.equal(body.projects[0]?.tenantId, acmeTenantId);
  });

  test("Acme token sent with Globex X-Tenant-Slug is rejected with 403", async () => {
    const res = await fetch(`${baseUrl}/me/projects`, {
      headers: {
        "X-Tenant-Slug": globexSlug,
        Authorization: `Bearer ${acmeToken}`,
      },
    });

    assert.equal(res.status, 403);
  });

  test("Suspending Acme blocks subsequent requests with 403 immediately", async () => {
    await setStatus(acmeTenantId, "SUSPENDED", "test:suite");

    const res = await fetch(`${baseUrl}/me/projects`, {
      headers: {
        "X-Tenant-Slug": acmeSlug,
        Authorization: `Bearer ${acmeToken}`,
      },
    });

    assert.equal(res.status, 403);
  });
});
