import { NextRequest, NextResponse } from "next/server";
import { applyConfidentialCacheHeaders } from "@/lib/confidential-cache";
import { ADMIN_MFA_NONCE_PATTERN, adminMfaProof } from "@/lib/admin-mfa-proof";
import { readAdminMfaSnapshot } from "@/lib/admin-totp";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/** Generation check for Edge middleware. The authenticator secret is not included. */
export async function GET(req: NextRequest) {
  const nonce = req.headers.get("x-miaha-mfa-nonce") ?? "";
  if (!ADMIN_MFA_NONCE_PATTERN.test(nonce)) {
    const rejected = NextResponse.json({ error: "Not found" }, { status: 400 });
    applyConfidentialCacheHeaders(rejected.headers);
    return rejected;
  }
  const snapshot = await readAdminMfaSnapshot();
  const secret = process.env.NEXTAUTH_SECRET?.trim() ?? "";
  const proof = secret ? await adminMfaProof(secret, snapshot, nonce) : "";
  const response = NextResponse.json({
    required: snapshot.required,
    generation: snapshot.generation,
    unavailable: snapshot.unavailable,
    proof,
  });
  applyConfidentialCacheHeaders(response.headers);
  return response;
}
