import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import {
  ADMIN_ACCOUNT_LIMIT,
  ADMIN_IP_LIMIT,
  ADMIN_PAIR_LIMIT,
  ADMIN_WINDOW_MS,
  adminLoginMemoryCountForTests,
  adminLoginScopes,
  adminLoginWindowMs,
  consumeAdminLoginAttempt,
  lastAdminLoginReservationForTests,
  releaseAdminLoginReservationForTests,
  resetAdminLoginMemoryForTests,
  setAdminLoginReserveForTests,
  setAdminLoginTimingPadForTests,
  trustedClientIp,
} from "../lib/admin-login-limit.ts";

const EMAIL = "admin.hash-check@example.test";
const PASSWORD = "Hash-Admin-3114";

function env(extra: Record<string, string> = {}) {
  return {
    NODE_ENV: "development",
    MIAHA_RATE_LIMIT_TEST: "1",
    MIAHA_ADMIN_RATE_STORE: "memory",
    MIAHA_ADMIN_RATE_WINDOW_MS: "5000",
    ADMIN_EMAIL: EMAIL,
    ...extra,
  };
}

describe("administrator login rate limit", () => {
  let now = 0;
  let checks = 0;

  beforeEach(() => {
    now = 10_000;
    checks = 0;
    resetAdminLoginMemoryForTests(() => now);
    setAdminLoginTimingPadForTests(async () => undefined);
    setAdminLoginReserveForTests(null);
  });

  async function attempt(password: unknown, extra?: { email?: unknown; headers?: Record<string, string>; environment?: Record<string, string> }) {
    return consumeAdminLoginAttempt({
      submittedEmail: extra && "email" in extra ? extra.email : EMAIL,
      submittedPassword: password,
      headers: extra?.headers,
      env: extra?.environment ?? env(),
      verify: async (submitted) => {
        checks += 1;
        return submitted === PASSWORD;
      },
    });
  }

  it("checks a wrong password and a correct password before the threshold", async () => {
    assert.equal(await attempt("wrong-password"), false);
    assert.equal(checks, 1);
    assert.equal(await attempt(PASSWORD), true);
    assert.equal(checks, 2);
  });

  it("stops checking passwords after five failures for the same account and address", async () => {
    for (let i = 0; i < ADMIN_PAIR_LIMIT; i += 1) assert.equal(await attempt("wrong-password"), false);
    assert.equal(checks, ADMIN_PAIR_LIMIT);
    assert.equal(await attempt(PASSWORD), false);
    assert.equal(checks, ADMIN_PAIR_LIMIT);
  });

  it("releases a successful attempt so the failure count does not include it", async () => {
    for (let i = 0; i < ADMIN_PAIR_LIMIT - 1; i += 1) assert.equal(await attempt("wrong-password"), false);
    assert.equal(await attempt(PASSWORD), true);
    assert.equal(await attempt("wrong-password"), false);
    assert.equal(await attempt(PASSWORD), false);
    assert.equal(checks, ADMIN_PAIR_LIMIT + 1);
  });

  it("allows attempts again after the isolated window expires and does not extend that window", async () => {
    for (let i = 0; i < ADMIN_PAIR_LIMIT; i += 1) assert.equal(await attempt("wrong-password"), false);
    now += 1000;
    for (let i = 0; i < 20; i += 1) assert.equal(await attempt(PASSWORD), false);
    assert.equal(checks, ADMIN_PAIR_LIMIT);
    now += 4000;
    assert.equal(await attempt(PASSWORD), true);
    assert.equal(checks, ADMIN_PAIR_LIMIT + 1);
  });

  it("counts simultaneous failures once each", async () => {
    const results = await Promise.all(Array.from({ length: 10 }, () => attempt("wrong-password")));
    assert.equal(results.filter(Boolean).length, 0);
    assert.equal(checks, ADMIN_PAIR_LIMIT);
    assert.equal(adminLoginMemoryCountForTests(adminLoginScopes(EMAIL, undefined, env())[0].key), ADMIN_PAIR_LIMIT);
    assert.equal(await attempt(PASSWORD), false);
    assert.equal(checks, ADMIN_PAIR_LIMIT);
  });

  it("ignores client forwarding headers outside Vercel", async () => {
    for (let i = 0; i < ADMIN_PAIR_LIMIT; i += 1) {
      assert.equal(await attempt("wrong-password", { headers: { "x-forwarded-for": `203.0.113.${i}` } }), false);
    }
    assert.equal(await attempt(PASSWORD, { headers: { "x-forwarded-for": "198.51.100.9", "x-real-ip": "198.51.100.9" } }), false);
    assert.equal(checks, ADMIN_PAIR_LIMIT);
    assert.equal(trustedClientIp({ "x-forwarded-for": "203.0.113.8" }, env()), "local");
  });

  it("uses only the platform address on Vercel and still limits that account across addresses", async () => {
    const production = env({ VERCEL: "1" });
    assert.equal(trustedClientIp({
      "x-forwarded-for": "203.0.113.8",
      "x-real-ip": "203.0.113.9",
      "x-vercel-forwarded-for": "198.51.100.10, 10.0.0.1",
    }, production), "198.51.100.10");
    assert.equal(trustedClientIp({ "x-forwarded-for": "203.0.113.8", "x-real-ip": "198.51.100.10" }, production), "unknown");
    assert.equal(trustedClientIp({ "x-vercel-forwarded-for": "::ffff:198.51.100.10" }, production), "198.51.100.10");
    for (let i = 0; i < ADMIN_ACCOUNT_LIMIT; i += 1) {
      const headers = { "x-vercel-forwarded-for": `198.51.100.${i + 1}` };
      assert.equal(await attempt("wrong-password", { headers, environment: production }), false);
    }
    assert.equal(await attempt(PASSWORD, { headers: { "x-vercel-forwarded-for": "198.51.100.200" }, environment: production }), false);
    assert.equal(checks, ADMIN_ACCOUNT_LIMIT);
  });

  it("limits one address across different submitted emails", async () => {
    let pads = 0;
    setAdminLoginTimingPadForTests(async () => {
      pads += 1;
    });
    for (let i = 0; i < ADMIN_IP_LIMIT; i += 1) {
      assert.equal(await attempt("wrong-password", { email: `person${i}@example.test` }), false);
    }
    assert.equal(await attempt(PASSWORD, { email: "fresh-person@example.test" }), false);
    assert.equal(pads, ADMIN_IP_LIMIT);
    assert.equal(checks, 0);
    const otherAddress = env({ VERCEL: "1" });
    assert.equal(await attempt("wrong-password", {
      email: "fresh-person@example.test",
      headers: { "x-vercel-forwarded-for": "198.51.100.20" },
      environment: otherAddress,
    }), false);
    assert.equal(pads, ADMIN_IP_LIMIT + 1);
  });

  it("denies sign-in when limiter storage is unavailable or fails", async () => {
    assert.equal(await attempt(PASSWORD, { environment: { NODE_ENV: "production", ADMIN_EMAIL: EMAIL } }), false);
    assert.equal(checks, 0);
    assert.equal(await attempt(PASSWORD, { environment: { NODE_ENV: "development", ADMIN_EMAIL: EMAIL } }), true);
    assert.equal(checks, 1);
    setAdminLoginReserveForTests(async () => {
      throw new Error(`failed while reading ${PASSWORD}`);
    });
    assert.equal(await attempt(PASSWORD), false);
    assert.equal(checks, 1);
  });

  it("returns a generic failure when the password check throws", async () => {
    await assert.doesNotReject(async () => {
      const accepted = await consumeAdminLoginAttempt({
        submittedEmail: EMAIL,
        submittedPassword: PASSWORD,
        env: env(),
        verify: async () => {
          throw new Error(PASSWORD);
        },
        timingPad: async () => undefined,
      });
      assert.equal(accepted, false);
    });
  });

  it("keeps the submitted email and password out of the storage keys", () => {
    const keys = adminLoginScopes(EMAIL, undefined, env()).map((scope) => scope.key).join(" ");
    assert.equal(keys.includes(EMAIL), false);
    assert.equal(keys.includes(PASSWORD), false);
    assert.equal(keys.includes("@"), false);
  });

  it("does not let a finished attempt change a newer window or go below zero", async () => {
    const key = adminLoginScopes(EMAIL, undefined, env())[0].key;
    const accepted = await consumeAdminLoginAttempt({
      submittedEmail: EMAIL,
      submittedPassword: PASSWORD,
      env: env(),
      timingPad: async () => undefined,
      verify: async () => {
        now = 15_000;
        assert.equal(await attempt("wrong-password"), false);
        assert.equal(adminLoginMemoryCountForTests(key), 1);
        return true;
      },
    });
    assert.equal(accepted, true);
    assert.equal(adminLoginMemoryCountForTests(key), 1);
    assert.deepEqual(await Promise.all([attempt(PASSWORD), attempt(PASSWORD)]), [true, true]);
    assert.equal(adminLoginMemoryCountForTests(key), 1);
  });

  it("releases one success twice and keeps three recorded failures", async () => {
    const key = adminLoginScopes(EMAIL, undefined, env())[0].key;
    for (let i = 0; i < 3; i += 1) assert.equal(await attempt("wrong-password"), false);
    assert.equal(await attempt(PASSWORD), true);
    const success = lastAdminLoginReservationForTests();
    assert.ok(success);
    await releaseAdminLoginReservationForTests({ submittedEmail: EMAIL, env: env(), ...success });
    assert.equal(adminLoginMemoryCountForTests(key), 3);
    let finishOther = (_accepted: boolean) => undefined;
    let markHeld = () => undefined;
    const held = new Promise<void>((resolve) => {
      markHeld = resolve;
    });
    const other = consumeAdminLoginAttempt({
      submittedEmail: EMAIL,
      submittedPassword: PASSWORD,
      env: env(),
      timingPad: async () => undefined,
      verify: () => {
        markHeld();
        return new Promise<boolean>((resolve) => {
          finishOther = resolve;
        });
      },
    });
    await held;
    assert.equal(adminLoginMemoryCountForTests(key), 4);
    await releaseAdminLoginReservationForTests({ submittedEmail: EMAIL, env: env(), ...success });
    assert.equal(adminLoginMemoryCountForTests(key), 4);
    finishOther(true);
    assert.equal(await other, true);
    assert.equal(adminLoginMemoryCountForTests(key), 3);
  });

  it("discards an expired success without leaving a negative counter", async () => {
    const key = adminLoginScopes(EMAIL, undefined, env())[0].key;
    const accepted = await consumeAdminLoginAttempt({
      submittedEmail: EMAIL,
      submittedPassword: PASSWORD,
      env: env(),
      timingPad: async () => undefined,
      verify: async () => {
        now = 15_000;
        return true;
      },
    });
    assert.equal(accepted, true);
    assert.equal(adminLoginMemoryCountForTests(key), null);
    assert.equal(await attempt("wrong-password"), false);
    assert.equal(adminLoginMemoryCountForTests(key), 1);
  });

  it("keeps the reservation when the second factor is rejected", async () => {
    const key = adminLoginScopes(EMAIL, undefined, env())[0].key;
    const accepted = await consumeAdminLoginAttempt({
      submittedEmail: EMAIL,
      submittedPassword: PASSWORD,
      env: env(),
      timingPad: async () => undefined,
      verify: async () => true,
      finish: async () => false,
    });
    assert.equal(accepted, false);
    assert.equal(adminLoginMemoryCountForTests(key), 1);
    const released = await consumeAdminLoginAttempt({
      submittedEmail: EMAIL,
      submittedPassword: PASSWORD,
      env: env(),
      timingPad: async () => undefined,
      verify: async () => true,
      finish: async () => true,
    });
    assert.equal(released, true);
    assert.equal(adminLoginMemoryCountForTests(key), 1);
  });

  it("ignores shortened test settings in production", () => {
    assert.equal(adminLoginWindowMs({
      NODE_ENV: "production",
      MIAHA_RATE_LIMIT_TEST: "1",
      MIAHA_ADMIN_RATE_WINDOW_MS: "1000",
    }), ADMIN_WINDOW_MS);
    assert.equal(adminLoginWindowMs(env()), 5000);
  });
});
