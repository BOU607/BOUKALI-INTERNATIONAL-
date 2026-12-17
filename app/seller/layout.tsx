"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { ConfidentialGate, ConfidentialSession, SignOutButton } from "@/components/ConfidentialSession";

export default function SellerLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  if (pathname === "/seller/login" || pathname === "/seller/register") {
    return <>{children}</>;
  }

  return (
    <ConfidentialSession role="seller">
      <div className="container mx-auto px-4 pt-6 flex items-center justify-between gap-4">
        <Link href="/seller/dashboard" className="text-sm text-ink-500 hover:text-stone-300" prefetch={false}>
          Seller
        </Link>
        <SignOutButton />
      </div>
      <ConfidentialGate>{children}</ConfidentialGate>
    </ConfidentialSession>
  );
}
