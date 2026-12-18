import { NextRequest, NextResponse } from "next/server";
import { Secret } from "otpauth";
import { applyConfidentialCacheHeaders } from "@/lib/confidential-cache";
import { activateAdminTotp, adminTotpSetupPermitted, canonicalRecoveryCode, readAdminMfaSnapshot, replaceAdminTotp, setupTokensMatch } from "@/lib/admin-totp";
import { retireAdministratorSessions } from "@/lib/session-access";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function hidden(): NextResponse {
  const response = NextResponse.json({ error: "Not found" }, { status: 404 });
  applyConfidentialCacheHeaders(response.headers);
  return response;
}

function answered(body: Record<string, unknown>, status: number): NextResponse {
  const response = NextResponse.json(body, { status });
  applyConfidentialCacheHeaders(response.headers);
  return response;
}

/**
 * Isolated enrollment used only by the local MFA test server.
 * Production always returns 404. A signed-in session is not accepted as authorization.
 */
export async function POST(req: NextRequest) {
  if (!adminTotpSetupPermitted(process.env)) return hidden();
  const expected = process.env.MIAHA_TOTP_SETUP_TOKEN?.trim() ?? "";
  const presented = req.headers.get("x-miaha-totp-setup") ?? "";
  if (!setupTokensMatch(presented, expected)) return hidden();

  let body: {
    action?: unknown;
    secretBase32?: unknown;
    code?: unknown;
    recoveryCodes?: unknown;
    expectedGeneration?: unknown;
  };
  try {
    body = await req.json();
  } catch {
    return answered({ error: "Invalid JSON" }, 400);
  }
  if (typeof body.secretBase32 !== "string" || body.secretBase32.length > 64) return answered({ error: "Invalid enrollment" }, 400);
  if (typeof body.code !== "string" || !/^\d{6}$/.test(body.code)) return answered({ error: "Invalid enrollment" }, 400);
  if (!Array.isArray(body.recoveryCodes) || body.recoveryCodes.length !== 8) return answered({ error: "Invalid enrollment" }, 400);
  if (body.recoveryCodes.some((code) => !canonicalRecoveryCode(code))) return answered({ error: "Invalid enrollment" }, 400);
  let secret: Secret;
  try {
    secret = Secret.fromBase32(body.secretBase32);
  } catch {
    return answered({ error: "Invalid enrollment" }, 400);
  }
  if (secret.bytes.length !== 20) return answered({ error: "Invalid enrollment" }, 400);
  const recoveryCodes = body.recoveryCodes.map((code) => String(code));

  if (body.action === "enroll") {
    const result = await activateAdminTotp({ secret, code: body.code, recoveryCodes });
    if (!result.ok) return answered({ error: "Conflict" }, 409);
    if (!(await retireAdministratorSessions())) {
      return answered({ error: "Session registry unavailable", generation: result.generation }, 503);
    }
    return answered({ generation: result.generation }, 200);
  }
  if (body.action === "replace") {
    const snapshot = await readAdminMfaSnapshot();
    const expectedGeneration = Number(body.expectedGeneration);
    if (!snapshot.required || snapshot.unavailable || expectedGeneration !== snapshot.generation) {
      return answered({ error: "Conflict" }, 409);
    }
    const result = await replaceAdminTotp({ expectedGeneration, secret, code: body.code, recoveryCodes });
    if (!result.ok) return answered({ error: "Conflict" }, 409);
    if (!(await retireAdministratorSessions())) {
      return answered({ error: "Session registry unavailable", generation: result.generation }, 503);
    }
    return answered({ generation: result.generation }, 200);
  }
  return answered({ error: "Invalid enrollment" }, 400);
}
