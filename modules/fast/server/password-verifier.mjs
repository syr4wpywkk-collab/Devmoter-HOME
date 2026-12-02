import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const derive = promisify(scrypt);
// Fixed versioned profile: 32 MiB per derivation, with three passes.
const PREFIX = "scrypt:v1:32768:8:3";
const OPTIONS = Object.freeze({ N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const MAX_PASSWORD_BYTES = 1024;
let active = false;

export class PasswordKdfBusyError extends Error {
  constructor() {
    super("Password verification is temporarily busy");
    this.code = "PASSWORD_KDF_BUSY";
  }
}

function validPassword(password) {
  return typeof password === "string" && password.length >= 16 &&
    Buffer.byteLength(password, "utf8") <= MAX_PASSWORD_BYTES;
}

function decodeCanonical(value, size) {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const decoded = Buffer.from(value, "base64url");
  return decoded.length === size && decoded.toString("base64url") === value
    ? decoded : null;
}

function parseVerifier(value) {
  if (typeof value !== "string" || value.length > 128) return null;
  const parts = value.split(":");
  if (parts.length !== 7 || parts.slice(0, 5).join(":") !== PREFIX) return null;
  const salt = decodeCanonical(parts[5], SALT_BYTES);
  const key = decodeCanonical(parts[6], KEY_BYTES);
  return salt && key ? { salt, key } : null;
}

export function isPasswordVerifier(value) {
  return parseVerifier(value) !== null;
}

async function deriveBounded(password, salt) {
  // One active derivation per process. Do not build an unbounded waiting queue.
  if (active) throw new PasswordKdfBusyError();
  active = true;
  let input;
  try {
    input = Buffer.from(password, "utf8");
    return await derive(input, salt, KEY_BYTES, OPTIONS);
  } finally {
    input?.fill(0);
    active = false;
  }
}

export async function createPasswordVerifier(password) {
  if (!validPassword(password)) throw new Error("Invalid authentication password");
  const salt = randomBytes(SALT_BYTES);
  const key = await deriveBounded(password, salt);
  try {
    return `${PREFIX}:${salt.toString("base64url")}:${key.toString("base64url")}`;
  } finally {
    key.fill(0);
  }
}

export async function verifyPassword(password, verifier) {
  if (!validPassword(password)) return false;
  const parsed = parseVerifier(verifier);
  if (!parsed) return false;
  let actual;
  try {
    actual = await deriveBounded(password, parsed.salt);
    return timingSafeEqual(actual, parsed.key);
  } finally {
    actual?.fill(0);
    parsed.key.fill(0);
  }
}
