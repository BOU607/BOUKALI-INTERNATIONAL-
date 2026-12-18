/**
 * Edge-safe administrator MFA decision.
 * This file must not import Node crypto, Redis, or the authenticator library.
 * Middleware and the Node session checks both use it so they accept the same tokens.
 */

/** Smallest authentication epoch. A counter, a timestamp, or a missing record cannot mint a smaller one. */
export const ADMIN_MFA_EPOCH_MIN = 4_503_599_627_370_496;

export type AdminMfaSnapshot = {
  /** The durable enforcement policy, or an operator flag, requires a second factor. */
  required: boolean;
  /** Current authenticator generation. Null when MFA is not active or cannot be read. */
  generation: number | null;
  /** Activation could not be proved inactive. Administrator sign-in and pages fail closed. */
  unavailable: boolean;
};

export function interpretAdminMfaResponse(
  status: number,
  body: unknown,
  proofValid: boolean,
  strict: boolean,
): AdminMfaSnapshot {
  const deny = (): AdminMfaSnapshot => ({ required: true, generation: null, unavailable: true });
  const open = (): AdminMfaSnapshot => ({ required: false, generation: null, unavailable: false });
  if (status !== 200 || !body || typeof body !== "object") return strict ? deny() : open();
  const record = body as Record<string, unknown>;
  if (typeof record.required !== "boolean" || typeof record.unavailable !== "boolean") return strict ? deny() : open();
  let generation: number | null;
  if (record.generation === null) generation = null;
  else if (
    typeof record.generation === "number"
    && Number.isSafeInteger(record.generation)
    && record.generation >= ADMIN_MFA_EPOCH_MIN
  ) {
    generation = record.generation;
  } else return deny();
  if (record.unavailable || (record.required && generation === null) || (!record.required && generation !== null)) {
    return deny();
  }
  if (!proofValid) return deny();
  return { required: record.required, generation, unavailable: false };
}

export function adminMfaAllows(role: unknown, mfaEpoch: unknown, snapshot: AdminMfaSnapshot): boolean {
  if (role !== "admin") return false;
  if (snapshot.unavailable) return false;
  if (!snapshot.required) return mfaEpoch === undefined || mfaEpoch === null;
  return typeof mfaEpoch === "number"
    && Number.isSafeInteger(mfaEpoch)
    && mfaEpoch >= ADMIN_MFA_EPOCH_MIN
    && mfaEpoch === snapshot.generation;
}
