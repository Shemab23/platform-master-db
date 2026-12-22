import { eq } from "drizzle-orm";
import type { NextFunction, Request, Response } from "express";
import { env } from "../config/env.js";
import { controlDb } from "../db/control/client.js";
import { tenants } from "../db/control/schema.js";

export interface ResolvedTenant {
  id: string;
  slug: string;
  name: string;
  status: "ACTIVE" | "SUSPENDED";
  planTier: "SILO" | "POOL";
  featureFlags: Record<string, boolean>;
}

declare global {
  namespace Express {
    interface Request {
      tenant?: ResolvedTenant;
    }
  }
}

function extractSlugFromHost(
  hostHeader: string | undefined,
  rootDomain: string,
): string | null {
  if (!hostHeader) return null;

  // Strip port if present (e.g. "acme.localhost:3000" -> "acme.localhost")
  const hostname = hostHeader.split(":")[0]?.trim().toLowerCase();
  const root = rootDomain.trim().toLowerCase();

  if (!hostname || !root) return null;

  const suffix = `.${root}`;
  if (!hostname.endsWith(suffix)) return null;

  const sub = hostname.slice(0, -suffix.length);
  if (!sub || sub.includes(".")) return null;

  return sub;
}

export async function resolveTenant(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  let slug = extractSlugFromHost(req.headers.host, env.ROOT_DOMAIN);

  if (!slug && env.ALLOW_TENANT_HEADER) {
    const headerVal = req.header("x-tenant-slug");
    if (headerVal && headerVal.trim()) {
      slug = headerVal.trim().toLowerCase();
    }
  }

  if (!slug) {
    res.status(400).json({ error: "Missing tenant identifier" });
    return;
  }

  const [tenant] = await controlDb
    .select({
      id: tenants.id,
      slug: tenants.slug,
      name: tenants.name,
      status: tenants.status,
      planTier: tenants.planTier,
      featureFlags: tenants.featureFlags,
    })
    .from(tenants)
    .where(eq(tenants.slug, slug))
    .limit(1);

  if (!tenant) {
    res.status(404).json({ error: "Tenant not found" });
    return;
  }

  if (tenant.status === "SUSPENDED") {
    res.status(403).json({ error: "Tenant is suspended" });
    return;
  }

  req.tenant = tenant;
  next();
}
