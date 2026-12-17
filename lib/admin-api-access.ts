/**
 * Jobs and services are platform records. They have no sellerId and no seller owner.
 * An authenticated seller receives forbidden whether or not the id exists.
 * Anonymous callers are unauthenticated. Only an administrator is allowed.
 */
export type AccessDecision = "unauthenticated" | "forbidden" | "allowed";

export function administratorAccessDecision(role: string | undefined, authenticated: boolean): AccessDecision {
  if (!authenticated) return "unauthenticated";
  if (role !== "admin") return "forbidden";
  return "allowed";
}
