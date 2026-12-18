import { NextResponse } from "next/server";

/** A browser return never marks an order paid. Reconciliation does that. */
export async function GET() {
  return NextResponse.json({ error: "Payment is recorded only after reconciliation" }, { status: 409 });
}
