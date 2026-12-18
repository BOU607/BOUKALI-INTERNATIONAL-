import { NextResponse } from "next/server";

/** The Prisma checkout path is closed so it cannot charge around the ledger. */
export async function POST() {
  return NextResponse.json({ error: "This payment route is disabled" }, { status: 410 });
}
