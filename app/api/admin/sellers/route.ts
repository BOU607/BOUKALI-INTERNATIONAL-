import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { getSellers } from "@/lib/sellers-persist";
import { sellerProfileForClient } from "@/lib/seller-access";

export async function GET() {
  const session = await getServerSession(authOptions);
  if (!session?.user?.role || session.user.role !== "admin") {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const sellers = await getSellers();
  const safe = sellers.map((seller) => sellerProfileForClient(seller));
  return NextResponse.json(safe);
}
