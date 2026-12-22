import type { NextFunction, Request, Response } from "express";
import {
  TOKEN_COOKIE_NAME,
  verifyAuthToken,
  type AuthTokenPayload,
} from "../auth/jwt.js";

declare global {
  namespace Express {
    interface Request {
      auth?: AuthTokenPayload;
    }
  }
}

function extractToken(req: Request): string | null {
  const cookieToken = req.cookies?.[TOKEN_COOKIE_NAME];
  if (typeof cookieToken === "string" && cookieToken.length > 0) {
    return cookieToken;
  }

  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const bearer = authHeader.slice("Bearer ".length).trim();
    if (bearer.length > 0) {
      return bearer;
    }
  }

  return null;
}

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
): Promise<void> {
  if (!req.tenant) {
    res.status(500).json({ error: "Tenant context missing before auth check" });
    return;
  }

  const token = extractToken(req);
  if (!token) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  try {
    const payload = await verifyAuthToken(token);

    if (payload.tenantId !== req.tenant.id) {
      res.status(403).json({ error: "Token does not belong to this tenant" });
      return;
    }

    req.auth = payload;
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}
