import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import type { Server } from "node:http";
import { eq, inArray } from "drizzle-orm";
import { defaultSummarizer } from "../src/ai/summarizer.js";
import { app } from "../src/app.js";
import { hashPassword } from "../src/auth/password.js";
import { env } from "../src/config/env.js";
import { decryptUrl, encryptUrl, fingerprint } from "../src/crypto/vault.js";
import { controlDb, controlPool } from "../src/db/control/client.js";
import {
  featureFlagsCatalog,
  globalUsers,
  platformAuditLogs,
  tenants,
} from "../src/db/control/schema.js";
import { projects } from "../src/db/data/schema.js";
import { closeAllTenantPools, getTenantDb } from "../src/db/router.js";
import {
  buildTenantReport,
  checkConnection,
  createTenant,
  registerFeatureFlag,
  removeFeatureFlag,
  setFlag,
  setStatus,
} from "../src/services/tenants.js";

let server: Server;
let baseUrl = "";

const runId = Date.now().toString(36);
const acmeSlug = `test-acme-${runId}`;
const globexSlug = `test-globex-${runId}`;
const customFlagKey = `test_flag_${runId}`;
const acmeEmail = `owner@${acmeSlug}.test`;
const testPassword = "TestPassword123!";

let acmeTenantId = "";
let globexTenantId = "";
let acmeUserId = "";
let acmeToken = "";
let acmeCookie = "";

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

  await controlDb
    .delete(featureFlagsCatalog)
    .where(eq(featureFlagsCatalog.key, customFlagKey));

  await controlDb
    .delete(platformAuditLogs)
    .where(eq(platformAuditLogs.actor, "test:suite"));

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

describe("Core Cryptography Vault", () => {
  test("encryptUrl / decryptUrl round-trips and enforces tenant AAD binding", () => {
    const sampleUrl =
      "postgresql://postgres.demo:secret@localhost:6543/postgres";
    const encrypted = encryptUrl(sampleUrl, acmeTenantId);

    assert.equal(decryptUrl(encrypted, acmeTenantId), sampleUrl);
    assert.throws(
      () => decryptUrl(encrypted, globexTenantId),
      "Decrypting with a different tenantId must throw",
    );
    assert.equal(fingerprint(sampleUrl), fingerprint(sampleUrl));
  });
});

describe("Milestone 1 Multi-Tenant API & Auth", () => {
  test("GET /health returns 200 without tenant header", async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean };
    assert.equal(body.ok, true);
  });

  test("Unknown tenant slug returns 404", async () => {
    const res = await fetch(`${baseUrl}/me/projects`, {
      headers: { "X-Tenant-Slug": "does-not-exist-tenant" },
    });
    assert.equal(res.status, 404);
  });

  test("POST /auth/login rejects wrong password and wrong tenant with identical 401", async () => {
    const wrongPassRes = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Tenant-Slug": acmeSlug,
      },
      body: JSON.stringify({ email: acmeEmail, password: "WrongPassword999!" }),
    });

    const wrongTenantRes = await fetch(`${baseUrl}/auth/login`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Tenant-Slug": globexSlug,
      },
      body: JSON.stringify({ email: acmeEmail, password: testPassword }),
    });

    assert.equal(wrongPassRes.status, 401);
    assert.equal(wrongTenantRes.status, 401);
    assert.deepEqual(await wrongPassRes.json(), await wrongTenantRes.json());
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
    acmeCookie = setCookie.split(";")[0] ?? "";

    const body = (await res.json()) as {
      token: string;
      user: { id: string; email: string; tenantId: string };
    };
    assert.ok(body.token.length > 20);
    assert.equal(body.user.tenantId, acmeTenantId);

    acmeToken = body.token;
  });

  test("GET /me/projects returns only Acme rows (via Bearer and Cookie)", async () => {
    const bearerRes = await fetch(`${baseUrl}/me/projects`, {
      headers: {
        "X-Tenant-Slug": acmeSlug,
        Authorization: `Bearer ${acmeToken}`,
      },
    });
    assert.equal(bearerRes.status, 200);
    const bearerBody = (await bearerRes.json()) as {
      projects: Array<{ tenantId: string; name: string }>;
    };
    assert.equal(bearerBody.projects.length, 1);
    assert.equal(bearerBody.projects[0]?.name, "Acme Secret Project");
    assert.equal(bearerBody.projects[0]?.tenantId, acmeTenantId);

    const cookieRes = await fetch(`${baseUrl}/me/projects`, {
      headers: {
        "X-Tenant-Slug": acmeSlug,
        Cookie: acmeCookie,
      },
    });
    assert.equal(cookieRes.status, 200);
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
});

describe("Feature Flags, Dynamic Catalog & AI Report", () => {
  test("requireFeature('billing') blocks when OFF (403) and allows when toggled ON (200)", async () => {
    const blockedRes = await fetch(`${baseUrl}/me/billing`, {
      headers: {
        "X-Tenant-Slug": acmeSlug,
        Authorization: `Bearer ${acmeToken}`,
      },
    });
    assert.equal(blockedRes.status, 403);

    await setFlag(acmeTenantId, "billing", true, "test:suite");

    const allowedRes = await fetch(`${baseUrl}/me/billing`, {
      headers: {
        "X-Tenant-Slug": acmeSlug,
        Authorization: `Bearer ${acmeToken}`,
      },
    });
    assert.equal(allowedRes.status, 200);
  });

  test("Registering a custom flag, assigning it, and removing it strips the flag from all tenants", async () => {
    await registerFeatureFlag(
      {
        key: customFlagKey,
        label: "Temporary Test Flag",
        description: "Created during test suite",
      },
      "test:suite",
    );

    const updated = await setFlag(
      acmeTenantId,
      customFlagKey,
      true,
      "test:suite",
    );
    assert.equal(updated.featureFlags[customFlagKey], true);

    const removal = await removeFeatureFlag(customFlagKey, "test:suite");
    assert.equal(removal.removedKey, customFlagKey);
    assert.equal(removal.affectedTenants, 1);

    const [reloaded] = await controlDb
      .select({ featureFlags: tenants.featureFlags })
      .from(tenants)
      .where(eq(tenants.id, acmeTenantId))
      .limit(1);

    assert.ok(reloaded);
    assert.equal(customFlagKey in reloaded.featureFlags, false);
  });

  test("checkConnection and buildTenantReport produce sanitized output with no secrets", async () => {
    const health = await checkConnection(acmeTenantId, "test:suite");
    assert.equal(health.ok, true);

    const report = await buildTenantReport(acmeTenantId, "test:suite");
    const summaryText = await defaultSummarizer.summarize(report);
    const serialized = JSON.stringify(report) + summaryText;

    assert.equal(serialized.includes("postgresql://"), false);
    assert.equal(serialized.includes(env.ENCRYPTION_KEY), false);
    assert.equal(serialized.includes(acmeEmail), false);
    assert.match(summaryText, /Test Acme Corp/);
  });
});

describe("Tenant Suspension", () => {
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
