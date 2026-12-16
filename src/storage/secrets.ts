/**
 * storage/secrets.ts
 *
 * Production cryptographic primitives:
 * - AES-256-GCM authenticated encryption with per-tenant AAD binding
 *   (ciphertext from Project A cannot be replayed in Project B)
 * - Scrypt password hashing with random 16-byte salt & timing-safe verification
 * - SHA-256 API key hashing & constant-time comparison
 */

import crypto from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const KEY_BYTES = 32;

export interface EncryptedPayload {
  ciphertext: string; // base64
  iv: string;         // base64
  authTag: string;    // base64
}

let warnedEphemeralKey = false;
let processEphemeralKey: Buffer | null = null;

/**
 * Derive a 256-bit encryption key from DUOSTACK_MASTER_KEY.
 * In production, refuses to run without a proper master key configured.
 */
export function resolveMasterKey(explicitKey?: string): Buffer {
  const raw = explicitKey ?? process.env["DUOSTACK_MASTER_KEY"];

  if (raw && raw.trim().length > 0) {
    if (raw.length < 16) {
      throw new Error("DUOSTACK_MASTER_KEY must be at least 16 characters");
    }
    return crypto.scryptSync(raw, "duostack-v2-secrets-salt", KEY_BYTES);
  }

  if (process.env["NODE_ENV"] === "production") {
    throw new Error(
      "SECURITY ERROR: DUOSTACK_MASTER_KEY must be set when NODE_ENV=production"
    );
  }

  // Dev/test ephemeral process-scoped fallback
  if (!warnedEphemeralKey) {
    warnedEphemeralKey = true;
    console.warn(
      "[security] DUOSTACK_MASTER_KEY not set — using ephemeral dev key (do NOT use in production)"
    );
  }
  if (!processEphemeralKey) {
    processEphemeralKey = crypto.randomBytes(KEY_BYTES);
  }
  return processEphemeralKey;
}

/**
 * Encrypt a secret bound cryptographically to `(projectId, secretName)` via GCM AAD.
 */
export function encryptSecret(
  plaintext: string,
  projectId: string,
  secretName: string,
  masterKey?: Buffer
): EncryptedPayload {
  const key = masterKey ?? resolveMasterKey();
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(Buffer.from(`${projectId}:${secretName}`, "utf-8"));

  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf-8"),
    cipher.final(),
  ]);

  return {
    ciphertext: encrypted.toString("base64"),
    iv: iv.toString("base64"),
    authTag: cipher.getAuthTag().toString("base64"),
  };
}

/**
 * Decrypt a secret and verify both integrity (authTag) and tenant scope (AAD).
 */
export function decryptSecret(
  payload: EncryptedPayload,
  projectId: string,
  secretName: string,
  masterKey?: Buffer
): string {
  const key = masterKey ?? resolveMasterKey();
  const iv = Buffer.from(payload.iv, "base64");
  const authTag = Buffer.from(payload.authTag, "base64");
  const ciphertext = Buffer.from(payload.ciphertext, "base64");

  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAAD(Buffer.from(`${projectId}:${secretName}`, "utf-8"));
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return decrypted.toString("utf-8");
}

// ─── Password Hashing (scrypt + timingSafeEqual) ──────────────────────────────

export async function hashPassword(password: string): Promise<string> {
  if (password.length < 8) {
    throw new Error("Password must be at least 8 characters");
  }
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, buf) => {
      if (err) reject(err);
      else resolve(buf);
    });
  });
  return `scrypt:${salt}:${derived.toString("hex")}`;
}

export async function verifyPassword(
  password: string,
  storedHash: string
): Promise<boolean> {
  const parts = storedHash.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = parts[1];
  const expectedHex = parts[2];
  if (!salt || !expectedHex) return false;

  const expected = Buffer.from(expectedHex, "hex");
  const actual = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (err, buf) => {
      if (err) reject(err);
      else resolve(buf);
    });
  });

  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

// ─── API Key Generation & Hashing ─────────────────────────────────────────────

export function generateApiKey(prefix = "ds_live"): {
  rawKey: string;
  keyPrefix: string;
  keyHash: string;
} {
  const token = crypto.randomBytes(24).toString("base64url");
  const rawKey = `${prefix}_${token}`;
  return {
    rawKey,
    keyPrefix: rawKey.slice(0, 12),
    keyHash: hashApiKey(rawKey),
  };
}

export function hashApiKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey, "utf-8").digest("hex");
}

export function constantTimeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "utf-8"), Buffer.from(b, "utf-8"));
}
