import { eq } from "drizzle-orm";
import { Router } from "express";
import { projects } from "../db/data/schema.js";
import { getTenantDb, TenantRouterError } from "../db/router.js";
import { requireAuth } from "../middleware/require-auth.js";
import { requireFeature } from "../middleware/require-feature.js";
import { resolveTenant } from "../middleware/resolve-tenant.js";

export const meRouter = Router();

meRouter.get("/me/projects", resolveTenant, requireAuth, async (req, res) => {
  const tenant = req.tenant;
  if (!tenant) {
    res.status(500).json({ error: "Tenant context missing" });
    return;
  }

  try {
    const db = await getTenantDb(tenant.id);

    const rows = await db
      .select({
        id: projects.id,
        tenantId: projects.tenantId,
        name: projects.name,
        createdAt: projects.createdAt,
      })
      .from(projects)
      .where(eq(projects.tenantId, tenant.id));

    res.status(200).json({
      tenant: {
        id: tenant.id,
        slug: tenant.slug,
        name: tenant.name,
      },
      projects: rows,
    });
  } catch (err: unknown) {
    if (err instanceof TenantRouterError) {
      res
        .status(err.code === "SUSPENDED" ? 403 : 404)
        .json({ error: err.message });
      return;
    }
    throw err;
  }
});

// Example feature-gated endpoint verifying requireFeature('billing')
meRouter.get(
  "/me/billing",
  resolveTenant,
  requireAuth,
  requireFeature("billing"),
  (req, res) => {
    res.status(200).json({
      tenantId: req.tenant?.id,
      billingEnabled: true,
    });
  },
);
