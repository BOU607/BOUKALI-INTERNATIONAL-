import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import { isCurrentAdministrator } from "@/lib/admin-request-auth";

/** Manual release is closed so a status field cannot record a payout. */
export async function POST(req: NextRequest) {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) return NextResponse.json({ error: "Server not configured" }, { status: 503 });
  const token = await getToken({ req, secret }).catch(() => null);
  if (!(await isCurrentAdministrator(token))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return NextResponse.json({ error: "Manual payout release is disabled" }, { status: 403 });
}
