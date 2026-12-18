import { timingSafeEqual } from "crypto";

/** Customer authorization for delivery confirmation. A mismatch is not an administrator session. */
export function customerEmailMatches(provided: string, recorded: string): boolean {
  const left = Buffer.from(provided.trim().toLowerCase());
  const right = Buffer.from(recorded.trim().toLowerCase());
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
