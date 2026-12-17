import { NextResponse } from "next/server";
import { applyConfidentialCacheHeaders } from "@/lib/confidential-cache";
import { requireAdministrator } from "@/lib/admin-api-auth";
import { getVisits, isKvConfigured } from "@/lib/visits-persist";

/** GET recent visits. Requires a valid administrator session. Sellers and other signed-in users receive 403. */
export async function GET() {
  const access = await requireAdministrator();
  if (!access.ok) return access.response;
  const visits = await getVisits();
  const response = NextResponse.json({ visits, kvConfigured: isKvConfigured() });
  applyConfidentialCacheHeaders(response.headers);
  return response;
}
