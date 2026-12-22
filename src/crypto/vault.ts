import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";
import "dotenv/config";

const rawKey = process.env.ENCRYPTION_KEY?.trim();

if (!rawKey) {
  throw new Error("ENCRYPTION_KEY is required");
}

function getKey(encryptionKey: string): Buffer {
  const isHex = /^[0-9a-fA-F]{64}$/.test(encryptionKey);
  const buf = Buffer.from(encryptionKey, isHex ? "hex" : "base64");
  if (buf.length !== 32) {
    throw new Error("ENCRYPTION_KEY must decode to exactly 32 bytes");
  }
  return buf;
}

const KEY = getKey(rawKey);

export interface EncryptedSecret {
  data: string;
  iv: string;
  authTag: string;
}

export function encryptUrl(url: string, tenantId: string): EncryptedSecret {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", KEY, iv);
  cipher.setAAD(Buffer.from(tenantId, "utf8"));

  const data = Buffer.concat([cipher.update(url, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    data: data.toString("base64"),
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
  };
}

export function decryptUrl(
  encrypted: EncryptedSecret,
  tenantId: string,
): string {
  const iv = Buffer.from(encrypted.iv, "base64");
  const authTag = Buffer.from(encrypted.authTag, "base64");
  const ciphertext = Buffer.from(encrypted.data, "base64");

  const decipher = createDecipheriv("aes-256-gcm", KEY, iv);
  decipher.setAAD(Buffer.from(tenantId, "utf8"));
  decipher.setAuthTag(authTag);

  const plaintext = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return plaintext.toString("utf8");
}

export function fingerprint(url: string): string {
  return createHmac("sha256", KEY).update(url, "utf8").digest("hex");
}
