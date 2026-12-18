import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { getToken } from "next-auth/jwt";
import { authOptions } from "@/lib/auth";
import { isCurrentAdministrator } from "@/lib/admin-request-auth";
import { getProductById, updateProduct, deleteProduct } from "@/lib/products-persist";
import type { Product } from "@/lib/types";

async function administratorOrOwner(req: NextRequest, sellerId: string | undefined): Promise<"admin" | "owner" | "denied"> {
  const token = await getToken({ req, secret: process.env.NEXTAUTH_SECRET }).catch(() => null);
  if (await isCurrentAdministrator(token)) return "admin";
  if (token?.role === "admin") return "denied";
  let session: { user?: { role?: string; id?: string } } | null = null;
  try {
    session = await getServerSession(authOptions);
  } catch {
    session = null;
  }
  if (session?.user?.role === "seller" && session.user.id === sellerId) return "owner";
  return "denied";
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const product = await getProductById(id);
  if (!product) return NextResponse.json({ error: "Not found" }, { status: 404 });
  return NextResponse.json(product);
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const product = await getProductById(id);
  if (!product) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (await administratorOrOwner(req, product.sellerId) === "denied") {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const body = (await req.json()) as Partial<Product>;
  const updated = await updateProduct(id, { ...body, id: product.id, sellerId: product.sellerId });
  return NextResponse.json(updated ?? product);
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const product = await getProductById(id);
  if (!product) return NextResponse.json({ error: "Not found" }, { status: 404 });
  if (await administratorOrOwner(_req, product.sellerId) === "denied") {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  await deleteProduct(id);
  return NextResponse.json({ ok: true });
}
