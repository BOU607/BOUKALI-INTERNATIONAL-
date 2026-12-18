import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { isCurrentAdministrator, jwtFromRequestCookies } from "@/lib/admin-request-auth";
import { getSellers } from "@/lib/sellers-persist";
import { sellerProfileForClient } from "@/lib/seller-access";

export async function GET() {
  const session = await getServerSession(authOptions).catch(() => null);
  if (session?.user?.role !== "admin" || !(await isCurrentAdministrator(await jwtFromRequestCookies()))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const sellers = await getSellers();
  const safe = sellers.map((seller) => sellerProfileForClient(seller));
  return NextResponse.json(safe);
}
