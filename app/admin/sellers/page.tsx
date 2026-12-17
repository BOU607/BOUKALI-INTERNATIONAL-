"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import type { Seller } from "@/lib/types";

export default function AdminSellersPage() {
  const [sellers, setSellers] = useState<Seller[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    fetch("/api/admin/sellers", { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) return [] as Seller[];
        const data = await response.json().catch(() => null);
        return Array.isArray(data) ? (data as Seller[]) : [];
      })
      .then((sellers) => {
        if (active) setSellers(sellers);
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (active) setSellers([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  const approve = async (id: string) => {
    const res = await fetch(`/api/admin/sellers/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status: "approved", isVerified: true }),
    });
    if (res.ok)
      setSellers((prev) =>
        prev.map((s) => (s.id === id ? { ...s, status: "approved" as const, isVerified: true } : s))
      );
  };

  if (loading) {
    return (
      <div className="space-y-4">
        {[1, 2, 3].map((i) => (
          <div key={i} className="card p-6 h-32 animate-pulse" />
        ))}
      </div>
    );
  }

  return (
    <div>
      <h2 className="font-display text-lg font-medium text-stone-200 mb-6">
        Sellers
      </h2>
      <p className="text-ink-500 text-sm mb-6">
        Review new sellers. Approve and verify only when you have checked their identity / business.
      </p>
      <div className="space-y-4">
        {sellers.length === 0 ? (
          <div className="text-ink-500 space-y-2">
            <p>No sellers yet.</p>
            <p className="text-sm">
              Sellers register themselves at{" "}
              <Link href="/seller/register" className="text-brand-400 hover:underline">
                Become a seller
              </Link>
              . After they register, they will appear here for you to approve.
            </p>
          </div>
        ) : (
          sellers.map((s) => (
            <div key={s.id} className="card p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
              <div>
                <p className="font-medium text-stone-200">{s.name}</p>
                <p className="text-sm text-ink-500">{s.email}</p>
                <p className="text-sm text-ink-500">{s.businessName}</p>
                {s.country && (
                  <p className="text-xs text-ink-500">
                    {s.country}
                    {s.city ? ` — ${s.city}` : ""}
                  </p>
                )}
                {s.website && (
                  <p className="text-xs text-ink-500 break-all">
                    <a href={s.website} target="_blank" rel="noopener noreferrer" className="underline">
                      {s.website}
                    </a>
                  </p>
                )}
                {s.phone && <p className="text-xs text-ink-500">{s.phone}</p>}
                {s.description && (
                  <p className="text-xs text-ink-500 mt-1 line-clamp-2">{s.description}</p>
                )}
                <span
                  className={`inline-flex mt-2 rounded-full px-3 py-1 text-xs font-medium ${
                    s.status === "approved" ? "bg-green-500/20 text-green-400" : "bg-ink-600 text-ink-400"
                  }`}
                >
                  {s.status}
                </span>
                {s.isVerified && (
                  <span className="inline-flex mt-1 rounded-full px-3 py-1 text-[11px] font-medium bg-brand-500/15 text-brand-300 border border-brand-500/40">
                    Verified seller
                  </span>
                )}
              </div>
              {s.status === "pending" && (
                <button
                  type="button"
                  onClick={() => approve(s.id)}
                  className="btn-primary text-sm py-2"
                >
                  Approve
                </button>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
