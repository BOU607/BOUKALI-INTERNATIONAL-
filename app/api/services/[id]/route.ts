import { NextRequest, NextResponse } from "next/server";
import { getServiceById, saveService, deleteService } from "@/lib/store";
import type { Service } from "@/lib/types";
import { applyConfidentialCacheHeaders } from "@/lib/confidential-cache";
import { notFoundResponse, requireAdministrator } from "@/lib/admin-api-auth";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const service = getServiceById(id);
  if (!service) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(service);
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const access = await requireAdministrator();
  if (!access.ok) return access.response;
  const { id } = await params;
  const service = getServiceById(id);
  if (!service) return notFoundResponse();
  const body = (await req.json().catch(() => null)) as Partial<Service> | null;
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid service" }, { status: 400 });
  }
  const updated: Service = {
    id: service.id,
    createdAt: service.createdAt,
    trade: typeof body.trade === "string" ? body.trade : service.trade,
    businessName: typeof body.businessName === "string" ? body.businessName : service.businessName,
    description: typeof body.description === "string" ? body.description : service.description,
    phone: typeof body.phone === "string" ? body.phone : service.phone,
    email: typeof body.email === "string" ? body.email : service.email,
    location: typeof body.location === "string" ? body.location : service.location,
  };
  saveService(updated);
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
  const service = getServiceById(id);
  if (!service) return notFoundResponse();
  deleteService(id);
  const response = NextResponse.json({ ok: true });
  applyConfidentialCacheHeaders(response.headers);
  return response;
}
