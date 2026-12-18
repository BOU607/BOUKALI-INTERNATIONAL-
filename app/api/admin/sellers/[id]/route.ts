import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { isCurrentAdministrator, jwtFromRequestCookies } from "@/lib/admin-request-auth";
import { updateSeller } from "@/lib/sellers-persist";
import { sellerProfileForClient } from "@/lib/seller-access";
import { accountKey, bumpAccountGeneration } from "@/lib/session-registry";
import { sessionEnforced } from "@/lib/session-policy";

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await getServerSession(authOptions).catch(() => null);
  if (session?.user?.role !== "admin" || !(await isCurrentAdministrator(await jwtFromRequestCookies()))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await params;
  const body = (await req.json()) as { status?: string; isVerified?: boolean };
  if (body.status && body.status !== "approved" && body.status !== "pending") {
    return NextResponse.json({ error: "Invalid status" }, { status: 400 });
  }
  if (sessionEnforced(process.env) && body.status) {
    try {
      await bumpAccountGeneration(accountKey("seller", id));
    } catch {
      return NextResponse.json({ error: "Session store unavailable" }, { status: 503 });
    }
  }
  const updated = await updateSeller(id, {
    ...(body.status ? { status: body.status as "approved" | "pending" } : {}),
    ...(typeof body.isVerified === "boolean" ? { isVerified: body.isVerified } : {}),
  });
  if (!updated) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(sellerProfileForClient(updated));
}
