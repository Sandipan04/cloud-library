/**
 * Web Crypto helpers: PBKDF2 password hashing, random tokens and SHA-256.
 *
 * Password material never leaves this module in plaintext and is never logged.
 */

const encoder = new TextEncoder();

export interface PasswordHash {
  hash: string;
  salt: string;
  iterations: number;
  algorithm: "PBKDF2-SHA256";
}

/** A fixed 16-byte salt used only to keep unknown-email logins timing-uniform. */
export const DUMMY_SALT = base64Encode(new Uint8Array(16));

export function base64Encode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] as number);
  }
  return btoa(binary);
}

export function base64Decode(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function base64UrlEncode(bytes: Uint8Array): string {
  return base64Encode(bytes)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

export function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}

export function randomToken(byteLength = 32): string {
  return base64UrlEncode(randomBytes(byteLength));
}

export function randomUuid(): string {
  return crypto.randomUUID();
}

export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return bytesToHex(new Uint8Array(digest));
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += (bytes[i] as number).toString(16).padStart(2, "0");
  }
  return hex;
}

async function deriveBits(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations,
      hash: "SHA-256",
    },
    key,
    256,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(
  password: string,
  iterations: number,
  saltBase64?: string,
): Promise<PasswordHash> {
  const salt = saltBase64 ? base64Decode(saltBase64) : randomBytes(16);
  const derived = await deriveBits(password, salt, iterations);
  return {
    hash: base64Encode(derived),
    salt: base64Encode(salt),
    iterations,
    algorithm: "PBKDF2-SHA256",
  };
}

export async function verifyPassword(
  password: string,
  saltBase64: string,
  expectedHashBase64: string,
  iterations: number,
): Promise<boolean> {
  const derived = await deriveBits(password, base64Decode(saltBase64), iterations);
  return constantTimeEqual(derived, base64Decode(expectedHashBase64));
}

/** Constant-time comparison that also does not short-circuit on length. */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  const length = Math.max(a.length, b.length);
  let diff = a.length === b.length ? 0 : 1;
  for (let i = 0; i < length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

const PASSWORD_ALPHABET =
  "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

/** Generate a temporary password suitable for a one-time login. */
export function randomPassword(length = 20): string {
  const limit = 256 - (256 % PASSWORD_ALPHABET.length);
  let result = "";
  while (result.length < length) {
    const bytes = randomBytes(length * 2);
    for (let i = 0; i < bytes.length && result.length < length; i++) {
      const byte = bytes[i] as number;
      if (byte < limit) result += PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length];
    }
  }
  return result;
}

export function passwordByteLength(password: string): number {
  return encoder.encode(password).length;
}
