import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assessSession,
  claimsAfterActivity,
  LEGACY_ABSOLUTE_SECONDS,
  limitsForRole,
  NORMAL_LIMITS,
  policySource,
  protectedApiAccess,
  sessionEnforced,
} from "../lib/session-policy.ts";

const testEnv = {
  NODE_ENV: "development",
  MIAHA_SESSION_TEST: "1",
  MIAHA_SESSION_ABSOLUTE_SECONDS: "45",
  MIAHA_SESSION_IDLE_SECONDS: "20",
};

describe("session policy selection", () => {
  it("keeps production on the existing 24-hour lifetime even if test variables are present", () => {
    const env = { ...testEnv, NODE_ENV: "production" };
    assert.equal(policySource(env), "production");
    assert.equal(sessionEnforced(env), false);
    assert.equal(limitsForRole("admin", env).absoluteSeconds, LEGACY_ABSOLUTE_SECONDS);
    assert.equal(limitsForRole("seller", env).idleSeconds, LEGACY_ABSOLUTE_SECONDS);
  });

  it("keeps development on the 24-hour lifetime until a mode is selected", () => {
    const env = { NODE_ENV: "development" };
    assert.equal(policySource(env), "legacy");
    assert.equal(sessionEnforced(env), false);
  });

  it("uses the approved role limits only when normal mode is explicit and not production", () => {
    const env = { NODE_ENV: "development", MIAHA_SESSION_LIMITS: "normal" };
    assert.deepEqual(limitsForRole("admin", env), { ...NORMAL_LIMITS.admin, source: "normal" });
    assert.deepEqual(limitsForRole("seller", env), { ...NORMAL_LIMITS.seller, source: "normal" });
    assert.equal(sessionEnforced({ ...env, NODE_ENV: "production" }), false);
  });

  it("accepts the isolated 45-second and 20-second window", () => {
    const limits = limitsForRole("seller", testEnv);
    assert.equal(limits.source, "test");
    assert.equal(limits.absoluteSeconds, 45);
    assert.equal(limits.idleSeconds, 20);
    assert.equal(limitsForRole("admin", testEnv).absoluteSeconds, 45);
  });

  it("ignores a test window that idle expiry could not be distinguished from", () => {
    const env = { ...testEnv, MIAHA_SESSION_IDLE_SECONDS: "10", MIAHA_SESSION_ABSOLUTE_SECONDS: "12" };
    assert.equal(policySource(env), "legacy");
    assert.equal(sessionEnforced(env), false);
  });
});

describe("absolute and idle decisions", () => {
  const claims = { role: "seller" as const, loginAt: 1_000, lastActive: 1_000 };

  it("accepts a session inside both limits", () => {
    const verdict = assessSession(claims, 1_019, testEnv);
    assert.equal(verdict.ok, true);
  });

  it("expires on inactivity without moving the original login time", () => {
    const verdict = assessSession(claims, 1_020, testEnv);
    assert.deepEqual(verdict, { ok: false, reason: "idle" });
    assert.equal(claimsAfterActivity(claims, 1_020, testEnv), null);
  });

  it("expires at the absolute limit even when activity is recent", () => {
    const active = { role: "admin" as const, loginAt: 1_000, lastActive: 1_040 };
    const verdict = assessSession(active, 1_045, testEnv);
    assert.deepEqual(verdict, { ok: false, reason: "absolute" });
  });

  it("records genuine activity without resetting loginAt", () => {
    assert.deepEqual(claimsAfterActivity(claims, 1_010, testEnv), { loginAt: 1_000, lastActive: 1_010 });
  });

  it("rejects a token that has no original login time", () => {
    assert.equal(assessSession({ role: "seller", lastActive: 1_000 }, 1_001, testEnv).ok, false);
  });
});

describe("protected API classification", () => {
  it("treats seller and administrator APIs as protected and leaves public routes alone", () => {
    assert.equal(protectedApiAccess("/api/seller/orders", "GET"), "seller");
    assert.equal(protectedApiAccess("/api/admin/sellers", "GET"), "admin");
    assert.equal(protectedApiAccess("/api/auth/session", "GET"), null);
    assert.equal(protectedApiAccess("/api/orders/ord-1/confirm-received", "POST"), null);
    assert.equal(protectedApiAccess("/api/orders/release-due", "POST"), null);
    assert.equal(protectedApiAccess("/api/products", "GET"), null);
    assert.equal(protectedApiAccess("/api/products/p1", "PUT"), "either");
  });
});
