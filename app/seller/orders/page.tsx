"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { OrderItem } from "@/lib/types";
import { formatAUD } from "@/lib/currency";

type SellerOrderView = {
  id: string;
  status: string;
  createdAt: string;
  sellerTotal: number;
  items: OrderItem[];
  customer: { name: string; address?: string };
};

export default function SellerOrdersPage() {
  const [orders, setOrders] = useState<SellerOrderView[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    fetch("/api/seller/orders", { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) return [] as SellerOrderView[];
        const data = await response.json().catch(() => null);
        return Array.isArray(data) ? (data as SellerOrderView[]) : [];
      })
      .then((orders) => {
        if (active) setOrders(orders);
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (active) setOrders([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  return (
    <div className="container mx-auto px-4 py-8">
      <Link href="/seller/dashboard" className="btn-ghost text-sm mb-6 inline-flex">
        ← Back to dashboard
      </Link>
      <h2 className="font-display text-lg font-medium text-stone-200 mb-6">
        Orders containing your products
      </h2>
      {loading ? (
        <p className="text-ink-500">Loading…</p>
      ) : orders.length === 0 ? (
        <p className="text-ink-500">No orders yet.</p>
      ) : (
        <div className="space-y-4">
          {orders.map((order) => {
            return (
              <div key={order.id} className="card p-6">
                <p className="font-mono text-sm text-ink-500">{order.id}</p>
                <p className="font-medium text-stone-200 mt-1">{order.customer.name}</p>
                {order.customer.address ? (
                  <p className="text-sm text-ink-500 mt-1">{order.customer.address}</p>
                ) : (
                  <p className="text-sm text-ink-500 mt-1">Digital service — delivery address is not shown.</p>
                )}
                <ul className="mt-3 space-y-1 text-sm text-ink-500">
                  {order.items.map((item) => (
                    <li key={item.productId}>
                      {item.name} × {item.quantity} — {formatAUD(item.price * item.quantity)}
                    </li>
                  ))}
                </ul>
                <p className="font-medium text-brand-400 mt-2">
                  Your total: {formatAUD(order.sellerTotal)}
                </p>
                <p className="text-xs text-ink-500 mt-1">
                  Status: {order.status} · {new Date(order.createdAt).toLocaleString()}
                </p>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
