/**
 * Edge-safe signature for the administrator MFA snapshot.
 * Middleware rejects an internal response whose signature does not match.
 * This file must not import Node crypto, Redis, or the authenticator library.
 */

import type { AdminMfaSnapshot } from "./admin-mfa-decision";

export const ADMIN_MFA_NONCE_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;

export function adminMfaNonce(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return bytesToBase64Url(bytes);
}

export function adminMfaProofPayload(snapshot: AdminMfaSnapshot, nonce: string): string {
  const generation = snapshot.generation === null ? "" : String(snapshot.generation);
  return `v2|${snapshot.required ? "1" : "0"}|${generation}|${snapshot.unavailable ? "1" : "0"}|${nonce}`;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function sameText(left: string, right: string): boolean {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  const length = Math.max(a.length, b.length);
  let diff = a.length === b.length ? 0 : 1;
  for (let index = 0; index < length; index += 1) {
    diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return diff === 0;
}

async function sign(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return bytesToBase64Url(new Uint8Array(mac));
}

export async function adminMfaProof(secret: string, snapshot: AdminMfaSnapshot, nonce: string): Promise<string> {
  return sign(secret, adminMfaProofPayload(snapshot, nonce));
}

export async function adminMfaProofMatches(secret: string, body: unknown, nonce: string): Promise<boolean> {
  if (!secret || !ADMIN_MFA_NONCE_PATTERN.test(nonce) || !body || typeof body !== "object") return false;
  const record = body as Record<string, unknown>;
  if (typeof record.required !== "boolean" || typeof record.unavailable !== "boolean") return false;
  if (typeof record.proof !== "string" || record.proof.length < 20 || record.proof.length > 200) return false;
  let generation: number | null;
  if (record.generation === null) generation = null;
  else if (typeof record.generation === "number" && Number.isSafeInteger(record.generation) && record.generation > 0) {
    generation = record.generation;
  } else return false;
  const expected = await adminMfaProof(secret, {
    required: record.required,
    generation,
    unavailable: record.unavailable,
  }, nonce);
  return sameText(expected, record.proof);
}
