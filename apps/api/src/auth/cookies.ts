import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const opaqueToken = /^[A-Za-z0-9_-]{43}$/;
const challenge = /^([A-Za-z0-9_-]{43})\.([0-9]{1,12})$/;
export const challengeTtlSeconds = 600;
export const sessionTtlSeconds = 7 * 24 * 60 * 60;

export function cookieNames(secure: boolean) {
  const prefix = secure ? "__Host-" : "";
  return { session: `${prefix}relaydesk-session`, preLogin: `${prefix}relaydesk-pre-csrf` };
}

export function readCookie(header: string | undefined, name: string): string | null {
  if (!header || header.length > 8_192) return null;
  let value: string | null = null;
  for (const pair of header.split(";")) {
    const equals = pair.indexOf("=");
    if (equals < 0 || pair.slice(0, equals).trim() !== name) continue;
    if (value !== null) return null;
    value = pair.slice(equals + 1).trim();
  }
  return value;
}

export function newOpaqueToken(): string {
  return randomBytes(32).toString("base64url");
}

export function sessionToken(header: string | undefined, name: string): string | null {
  const raw = readCookie(header, name);
  return raw !== null && opaqueToken.test(raw) ? raw : null;
}

export function newChallenge(nowSeconds: number): string {
  return `${newOpaqueToken()}.${String(nowSeconds)}`;
}

export function activeChallenge(
  header: string | undefined,
  name: string,
  nowSeconds: number,
): string | null {
  const cookie = readCookie(header, name);
  if (cookie === null) return null;
  const parts = challenge.exec(cookie);
  if (!parts) return null;
  const issuedAt = Number(parts[2]);
  return issuedAt <= nowSeconds && nowSeconds < issuedAt + challengeTtlSeconds ? cookie : null;
}

export function csrfToken(secret: string, purpose: "prelogin" | "session", value: string): string {
  return createHmac("sha256", secret).update(`relaydesk-csrf-v1:${purpose}:${value}`).digest("base64url");
}

export function validCsrfToken(provided: string | string[] | undefined, expected: string): boolean {
  return typeof provided === "string" && opaqueToken.test(provided)
    && timingSafeEqual(Buffer.from(provided, "ascii"), Buffer.from(expected, "ascii"));
}

export function serializeCookie(name: string, value: string, maxAge: number, secure: boolean): string {
  const cookie = `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;
  return secure ? `${cookie}; Secure` : cookie;
}
