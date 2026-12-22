import { SignJWT, jwtVerify } from "jose";
import { env } from "../config/env.js";

const secretKey = new TextEncoder().encode(env.JWT_SECRET);
const ALG = "HS256";
export const TOKEN_COOKIE_NAME = "session_token";

export interface AuthTokenPayload {
  userId: string;
  tenantId: string;
}

export async function signAuthToken(
  payload: AuthTokenPayload,
): Promise<string> {
  return await new SignJWT({ tenantId: payload.tenantId })
    .setProtectedHeader({ alg: ALG })
    .setSubject(payload.userId)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(secretKey);
}

export async function verifyAuthToken(
  token: string,
): Promise<AuthTokenPayload> {
  const { payload } = await jwtVerify(token, secretKey, {
    algorithms: [ALG],
  });

  if (typeof payload.sub !== "string" || typeof payload.tenantId !== "string") {
    throw new Error("Invalid token claims");
  }

  return {
    userId: payload.sub,
    tenantId: payload.tenantId,
  };
}
