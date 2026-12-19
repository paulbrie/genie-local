import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * AES-256-GCM with the key handed in: crypto.ts's body, without its "server-only" guard and its reading of
 * APP_ENC_KEY, so a CLI (scripts/voice.mts) and the tests encrypt and decrypt what the app does. Output format:
 *   v1:<iv b64>:<authTag b64>:<ciphertext b64>
 */

/** APP_ENC_KEY's value as the key: 32 bytes, base64- or hex-encoded (the installer writes 64 hex characters). */
export function encKeyOf(value: string | undefined): Buffer {
  if (!value) throw new Error("APP_ENC_KEY is not set (see .env.local)");
  // (64 hex characters, which base64 would read as 48 bytes)
  const k = /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, "hex") : Buffer.from(value, "base64");
  if (k.length !== 32) {
    throw new Error("APP_ENC_KEY must be 32 bytes (base64- or hex-encoded)");
  }
  return k;
}

export function encryptWith(key: Buffer, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
}

export function decryptWith(key: Buffer, payload: string): string {
  const parts = payload.split(":");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("malformed encrypted value");
  }
  const [, ivB64, tagB64, dataB64] = parts;
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, "base64")), decipher.final()]).toString("utf8");
}
