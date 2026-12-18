import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import { isCurrentAdministrator } from "@/lib/admin-request-auth";
import { prisma } from "@/lib/prisma";

export async function GET(req: NextRequest) {
  if (process.env.MIAHA_LEDGER === "postgres") {
    return NextResponse.json({ error: "Manual payouts cannot bypass the ledger" }, { status: 403 });
  }
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "Server not configured" }, { status: 503 });
  }
  const token = await getToken({ req, secret }).catch(() => null);
  if (!(await isCurrentAdministrator(token))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const payouts = await prisma.payout.findMany({
    where: { status: { in: ["pending_manual", "blocked", "cancelled"] } },
    include: { order: true },
    orderBy: { createdAt: "desc" },
    take: 200,
  });

  return NextResponse.json(payouts);
}

