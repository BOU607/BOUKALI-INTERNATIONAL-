import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { saveProduct } from "@/lib/store";
import type { Product } from "@/lib/types";

export async function POST(req: NextRequest) {
  const session = await getServerSession(authOptions);
  if (session?.user?.role !== "admin") {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const body = (await req.json()) as Omit<Product, "id" | "createdAt">;
  const id = String(Date.now());
  const product: Product = {
    ...body,
    id,
    createdAt: new Date().toISOString(),
  };
  saveProduct(product);
  return NextResponse.json(product);
}
