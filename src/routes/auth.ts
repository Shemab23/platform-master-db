import { eq } from "drizzle-orm";
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { signAuthToken, TOKEN_COOKIE_NAME } from "../auth/jwt.js";
import { verifyPassword } from "../auth/password.js";
import { env } from "../config/env.js";
import { controlDb } from "../db/control/client.js";
import { globalUsers } from "../db/control/schema.js";
import { resolveTenant } from "../middleware/resolve-tenant.js";

export const authRouter = Router();

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 15, // 15 login attempts per IP per window
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { error: "Too many login attempts. Please try again later." },
});

const loginBodySchema = z.object({
  email: z.string().trim().min(1),
  password: z.string().min(1),
});

authRouter.post(
  "/auth/login",
  resolveTenant,
  loginLimiter,
  async (req, res) => {
    const tenant = req.tenant;
    if (!tenant) {
      res.status(500).json({ error: "Tenant context missing" });
      return;
    }

    const parsed = loginBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Email and password are required" });
      return;
    }

    const email = parsed.data.email.toLowerCase();
    const invalidMessage = "Invalid email or password";

    const [user] = await controlDb
      .select({
        id: globalUsers.id,
        email: globalUsers.email,
        passwordHash: globalUsers.passwordHash,
        defaultTenantId: globalUsers.defaultTenantId,
      })
      .from(globalUsers)
      .where(eq(globalUsers.email, email))
      .limit(1);

    if (!user || user.defaultTenantId !== tenant.id) {
      res.status(401).json({ error: invalidMessage });
      return;
    }

    const validPassword = await verifyPassword(
      user.passwordHash,
      parsed.data.password,
    );
    if (!validPassword) {
      res.status(401).json({ error: invalidMessage });
      return;
    }

    const token = await signAuthToken({
      userId: user.id,
      tenantId: tenant.id,
    });

    res.cookie(TOKEN_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: env.NODE_ENV === "production",
      maxAge: 60 * 60 * 1000, // 1 hour
    });

    res.status(200).json({
      token,
      user: {
        id: user.id,
        email: user.email,
        tenantId: tenant.id,
      },
    });
  },
);

authRouter.post("/auth/logout", (_req, res) => {
  res.clearCookie(TOKEN_COOKIE_NAME, {
    httpOnly: true,
    sameSite: "lax",
    secure: env.NODE_ENV === "production",
  });
  res.status(200).json({ ok: true });
});
