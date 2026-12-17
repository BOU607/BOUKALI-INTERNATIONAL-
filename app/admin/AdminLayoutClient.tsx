"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ConfidentialGate, ConfidentialSession, SignOutButton } from "@/components/ConfidentialSession";
import { AdminNav } from "./AdminNav";

export function AdminLayoutClient({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const isLogin = pathname === "/admin/login";

  if (isLogin) {
    return <>{children}</>;
  }

  return (
    <ConfidentialSession role="admin">
      <div className="container mx-auto px-4 py-8">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-8">
          <div>
            <Link href="/" className="text-ink-500 hover:text-stone-300 text-sm" prefetch={false}>
              ← Back to store
            </Link>
            <h1 className="font-display text-2xl font-semibold text-stone-100 mt-1">Admin</h1>
          </div>
          <div className="flex flex-col items-start sm:items-end gap-3">
            <SignOutButton />
            <AdminNav />
          </div>
        </div>
        <ConfidentialGate>{children}</ConfidentialGate>
      </div>
    </ConfidentialSession>
  );
}
