import { NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { getOrders } from "@/lib/orders-persist";
import { ordersForSeller } from "@/lib/seller-access";

/** Seller orders. The seller id comes only from the session. Query parameters are ignored. */
export async function GET() {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id || session.user.role !== "seller") {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const orders = await getOrders();
  return NextResponse.json(ordersForSeller(orders, session.user.id));
}
