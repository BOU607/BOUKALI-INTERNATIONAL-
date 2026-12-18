import { timingSafeEqual } from "crypto";

function sameSecret(provided: string, expected: string): boolean {
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

/** Scheduled payout release. A missing secret rejects the request. */
export function cronRequestAuthorized(headers: { get(name: string): string | null }, secret: string | undefined): boolean {
  const expected = secret?.trim() ?? "";
  if (!expected) return false;
  const header = headers.get("x-cron-secret") ?? "";
  if (header && sameSecret(header, expected)) return true;
  const authorization = headers.get("authorization") ?? "";
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : "";
  return Boolean(bearer) && sameSecret(bearer, expected);
}
