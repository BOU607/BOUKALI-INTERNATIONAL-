/** @type {import('next').NextConfig} */
const ALLOWED_DIST_DIRS = new Set([".next", ".next-integration", ".next-auth-monitor", ".next-release", ".next-rate-limit", ".next-totp", ".next-session", ".next-rollback", ".next-payment", ".next-phase7", ".next-phase7-release"]);

/**
 * Production verification uses `.next`.
 * The seller integration test sets MIAHA_DIST_DIR=.next-integration.
 * The authentication monitor uses MIAHA_DIST_DIR=.next-auth-monitor.
 * A release verification build uses MIAHA_DIST_DIR=.next-release.
 * The administrator rate-limit monitor uses MIAHA_DIST_DIR=.next-rate-limit.
 * The administrator authenticator monitor uses MIAHA_DIST_DIR=.next-totp.
 * The session enforcement monitor uses MIAHA_DIST_DIR=.next-session.
 * The safe rollback build uses MIAHA_DIST_DIR=.next-rollback. Start it only on an isolated port.
 * The isolated payment server uses MIAHA_DIST_DIR=.next-payment on port 3120.
 * The PostgreSQL ledger server uses MIAHA_DIST_DIR=.next-phase7 on port 3121.
 * A Phase 7 production-mode check uses MIAHA_DIST_DIR=.next-phase7-release.
 * Neither development server can replace the production files.
 */
function distDir() {
  const requested = (process.env.MIAHA_DIST_DIR || "").trim();
  if (!requested) return ".next";
  if (!ALLOWED_DIST_DIRS.has(requested)) {
    throw new Error("MIAHA_DIST_DIR must be .next, .next-integration, .next-auth-monitor, .next-release, .next-rate-limit, .next-totp, .next-session, .next-rollback, .next-payment, .next-phase7, or .next-phase7-release");
  }
  return requested;
}

const nextConfig = {
  distDir: distDir(),
  poweredByHeader: false,
  experimental: {
    instrumentationHook: true,
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
        ],
      },
    ];
  },
};
module.exports = nextConfig;
