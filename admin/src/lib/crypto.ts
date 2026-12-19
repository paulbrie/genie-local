import "server-only";

import { decryptWith, encKeyOf, encryptWith } from "./crypto-core";

/**
 * AES-256-GCM encryption for connection passwords at rest. Key comes from
 * APP_ENC_KEY (32 bytes, base64 or hex) in .env.local. Output format:
 *   v1:<iv b64>:<authTag b64>:<ciphertext b64>
 * The work is crypto-core.ts's (the key handed in), shared with the CLIs.
 */
const KEY_B64 = process.env.APP_ENC_KEY;

export function encrypt(plain: string): string {
  return encryptWith(encKeyOf(KEY_B64), plain);
}

export function decrypt(payload: string): string {
  return decryptWith(encKeyOf(KEY_B64), payload);
}
