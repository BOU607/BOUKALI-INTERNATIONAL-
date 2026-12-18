import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encode } from "next-auth/jwt";
import { cronRequestAuthorized } from "../lib/cron-auth.ts";
import { customerEmailMatches } from "../lib/customer-confirm-auth.ts";
import { capSessionCookieHeaders, logoutFailureResponse, sessionCookiePieces } from "../lib/session-cookie.ts";
import { nowSeconds } from "../lib/session-policy.ts";

const secret = "phase5-cookie-test-secret";
const env = {
  NODE_ENV: "production",
  NEXTAUTH_SECRET: secret,
};

describe("role cookie lifetime", () => {
  it("splits a long session into chunks and clears the unused names", () => {
    const pieces = sessionCookiePieces("next-auth.session-token", "a".repeat(8000));
    assert.ok(pieces.length > 1);
    assert.equal(pieces[0].name, "next-auth.session-token.0");
    assert.equal(pieces.map((piece) => piece.value).join(""), "a".repeat(8000));
  });

  it("rewrites every issued chunk to the role absolute lifetime", async () => {
    const absolute = 8 * 60 * 60;
    const loginAt = nowSeconds() - 10;
    const value = await encode({
      token: { role: "admin", loginAt, lastActive: loginAt, sid: "sid-admin" },
      secret,
      maxAge: 24 * 60 * 60,
    });
    const pieces = sessionCookiePieces("next-auth.session-token", value);
    const headers = new Headers();
    for (const piece of pieces) headers.append("set-cookie", `${piece.name}=${piece.value}; Path=/; HttpOnly; Max-Age=86400`);
    headers.append("set-cookie", "next-auth.csrf-token=csrf; Path=/; Max-Age=3600");
    const response = new Response("ok", { headers });
    const before = nowSeconds();
    const capped = await capSessionCookieHeaders(response, env);
    const after = nowSeconds();
    const cookies = capped.headers.getSetCookie();
    const session = cookies.filter((cookie) => cookie.startsWith("next-auth.session-token"));
    const issued = session.filter((cookie) => /session-token(?:\.\d+)?=[^;]/.test(cookie));
    const ages = issued.map((cookie) => Number(/Max-Age=(\d+)/.exec(cookie)?.[1]));
    const allowed = new Set<number>();
    for (let instant = before; instant <= after; instant += 1) allowed.add(loginAt + absolute - instant);
    assert.equal(issued.length, pieces.length);
    assert.equal(ages.length, issued.length);
    assert.equal(new Set(ages).size, 1);
    assert.ok(allowed.has(ages[0]));
    assert.ok(ages[0] <= absolute - 10);
    assert.ok(ages[0] < absolute);
    assert.equal(session.some((cookie) => cookie.includes("Max-Age=86400")), false);
    assert.ok(cookies.some((cookie) => cookie.startsWith("next-auth.csrf-token=") && cookie.includes("Max-Age=3600")));
    assert.equal(await capped.text(), "ok");
  });

  it("caps two concurrent refreshes at the same absolute end", async () => {
    const now = nowSeconds();
    const loginAt = now - 5;
    const seller = {
      NODE_ENV: "development",
      MIAHA_SESSION_TEST: "1",
      MIAHA_SESSION_SELLER_IDLE_SECONDS: "35",
      MIAHA_SESSION_SELLER_ABSOLUTE_SECONDS: "80",
      MIAHA_SESSION_ADMIN_IDLE_SECONDS: "20",
      MIAHA_SESSION_ADMIN_ABSOLUTE_SECONDS: "50",
      NEXTAUTH_SECRET: secret,
    };
    const value = await encode({
      token: { role: "seller", loginAt, lastActive: loginAt, sid: "sid-seller" },
      secret,
      maxAge: 80,
    });
    const responses = await Promise.all([0, 1].map(async () => {
      const response = new Response(null, { headers: { "set-cookie": `next-auth.session-token=${value}; Path=/; Max-Age=99999` } });
      return capSessionCookieHeaders(response, seller);
    }));
    const ages = responses.map((response) => {
      const cookie = response.headers.getSetCookie().find((item) => item.startsWith("next-auth.session-token=")) ?? "";
      return Number(/Max-Age=(\d+)/.exec(cookie)?.[1]);
    });
    assert.ok(ages.every((age) => age <= 80 && age >= 74));
  });
});

describe("logout recovery", () => {
  it("reports registry failure instead of a successful logout", () => {
    const failure = logoutFailureResponse();
    assert.equal(failure.status, 503);
    assert.match(failure.body.recovery, /cookie stays/);
    assert.match(failure.body.recovery, /absolute lifetime/);
  });
});

describe("customer and scheduled authorization", () => {
  it("matches the customer email without accepting a different customer", () => {
    assert.equal(customerEmailMatches(" Buyer@Example.test ", "buyer@example.test"), true);
    assert.equal(customerEmailMatches("other@example.test", "buyer@example.test"), false);
    assert.equal(customerEmailMatches("", "buyer@example.test"), false);
  });

  it("requires the cron secret and rejects a missing or wrong secret", () => {
    const headers = (values: Record<string, string>) => ({ get: (name: string) => values[name.toLowerCase()] ?? null });
    assert.equal(cronRequestAuthorized(headers({}), undefined), false);
    assert.equal(cronRequestAuthorized(headers({ "x-cron-secret": "right" }), "right"), true);
    assert.equal(cronRequestAuthorized(headers({ authorization: "Bearer right" }), "right"), true);
    assert.equal(cronRequestAuthorized(headers({ "x-cron-secret": "wrong" }), "right"), false);
    assert.equal(cronRequestAuthorized(headers({ authorization: "Bearer wrong" }), "right"), false);
  });
});
