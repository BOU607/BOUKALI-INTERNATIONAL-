import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { isCurrentAdministrator, jwtFromRequestCookies } from "@/lib/admin-request-auth";
import { saveService } from "@/lib/store";
import type { Service } from "@/lib/types";

export async function POST(req: NextRequest) {
  const session = await getServerSession(authOptions).catch(() => null);
  if (session?.user?.role !== "admin" || !(await isCurrentAdministrator(await jwtFromRequestCookies()))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const body = (await req.json()) as Omit<Service, "id" | "createdAt">;
  const id = String(Date.now());
  const service: Service = {
    ...body,
    id,
    createdAt: new Date().toISOString(),
  };
  saveService(service);
  return NextResponse.json(service);
}
