import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { isCurrentAdministrator, jwtFromRequestCookies } from "@/lib/admin-request-auth";
import { saveJob } from "@/lib/store";
import type { Job } from "@/lib/types";

export async function POST(req: NextRequest) {
  const session = await getServerSession(authOptions).catch(() => null);
  if (session?.user?.role !== "admin" || !(await isCurrentAdministrator(await jwtFromRequestCookies()))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const body = (await req.json()) as Omit<Job, "id" | "createdAt">;
  const id = String(Date.now());
  const job: Job = {
    ...body,
    category: body.category || "Other",
    id,
    createdAt: new Date().toISOString(),
  };
  saveJob(job);
  return NextResponse.json(job);
}
