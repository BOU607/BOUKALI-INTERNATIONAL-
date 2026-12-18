import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import { isCurrentAdministrator } from "@/lib/admin-request-auth";

/** Administrator delivery release cannot move money while the payout policy is off. */
export async function POST(req: NextRequest) {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) return NextResponse.json({ error: "Server not configured" }, { status: 503 });
  const token = await getToken({ req, secret }).catch(() => null);
  if (!(await isCurrentAdministrator(token))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return NextResponse.json({ error: "Automatic seller release is disabled" }, { status: 403 });
}
