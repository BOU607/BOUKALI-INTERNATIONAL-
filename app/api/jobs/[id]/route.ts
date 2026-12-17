import { NextRequest, NextResponse } from "next/server";
import { getJobById, saveJob, deleteJob } from "@/lib/store";
import type { Job } from "@/lib/types";
import { applyConfidentialCacheHeaders } from "@/lib/confidential-cache";
import { notFoundResponse, requireAdministrator } from "@/lib/admin-api-auth";

const JOB_TYPES = new Set<Job["type"]>(["full-time", "part-time", "contract", "internship"]);

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const job = getJobById(id);
  if (!job) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(job);
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const access = await requireAdministrator();
  if (!access.ok) return access.response;
  const { id } = await params;
  const job = getJobById(id);
  if (!job) return notFoundResponse();
  const body = (await req.json().catch(() => null)) as Partial<Job> | null;
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid job" }, { status: 400 });
  }
  const updated: Job = {
    id: job.id,
    createdAt: job.createdAt,
    title: typeof body.title === "string" ? body.title : job.title,
    company: typeof body.company === "string" ? body.company : job.company,
    location: typeof body.location === "string" ? body.location : job.location,
    type: typeof body.type === "string" && JOB_TYPES.has(body.type) ? body.type : job.type,
    category: typeof body.category === "string" ? body.category : job.category,
    description: typeof body.description === "string" ? body.description : job.description,
  };
  saveJob(updated);
  const response = NextResponse.json(updated);
  applyConfidentialCacheHeaders(response.headers);
  return response;
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const access = await requireAdministrator();
  if (!access.ok) return access.response;
  const { id } = await params;
  const job = getJobById(id);
  if (!job) return notFoundResponse();
  deleteJob(id);
  const response = NextResponse.json({ ok: true });
  applyConfidentialCacheHeaders(response.headers);
  return response;
}
