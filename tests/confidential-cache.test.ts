import assert from "node:assert/strict";
import { IncomingMessage, ServerResponse } from "http";
import { Socket } from "net";
import { describe, it } from "node:test";
import {
  applyConfidentialCacheHeaders,
  confidentialApplyBlocked,
  CONFIDENTIAL_CACHE_CONTROL,
  CONFIDENTIAL_WATCH_INTERVAL_MS,
  decideConfidentialApply,
  isConfidentialDataResponse,
  isConfidentialRequest,
  sessionWatchDecision,
  varyWithCookie,
} from "../lib/confidential-cache.ts";
import { installConfidentialResponseGuard } from "../lib/confidential-response-guard.ts";

function headers() {
  const values = new Map<string, string>();
  return {
    values,
    get(name: string) {
      return values.get(name.toLowerCase()) ?? null;
    },
    set(name: string, value: string) {
      values.set(name.toLowerCase(), value);
    },
  };
}

function responseFor(url: string, method = "GET") {
  const socket = new Socket();
  const request = new IncomingMessage(socket);
  request.url = url;
  request.method = method;
  return new ServerResponse(request);
}

describe("confidential cache headers", () => {
  it("denies a watch when the network fails, the server fails, or the session is not allowed", () => {
    assert.equal(sessionWatchDecision(null, null), "deny");
    assert.equal(sessionWatchDecision(0, true), "deny");
    assert.equal(sessionWatchDecision(500, true), "deny");
    assert.equal(sessionWatchDecision(401, false), "deny");
    assert.equal(sessionWatchDecision(200, false), "deny");
    assert.equal(sessionWatchDecision(200, null), "deny");
    assert.equal(sessionWatchDecision(200, true), "allow");
  });

  it("discards a confidential payload unless the same generation is still live and freshly allowed", () => {
    const live = { requestGeneration: 2, currentGeneration: 2, terminated: false, concealed: false };
    assert.equal(decideConfidentialApply({ ...live, watchStatus: 200, watchOk: true }), "apply");
    assert.equal(decideConfidentialApply({ ...live, currentGeneration: 3, watchStatus: 200, watchOk: true }), "discard");
    assert.equal(decideConfidentialApply({ ...live, terminated: true, watchStatus: 200, watchOk: true }), "discard");
    assert.equal(decideConfidentialApply({
      requestGeneration: 4,
      currentGeneration: 4,
      terminated: true,
      concealed: false,
      watchStatus: 200,
      watchOk: true,
    }), "discard");
    assert.equal(decideConfidentialApply({ ...live, concealed: true, watchStatus: 200, watchOk: true }), "discard");
    assert.equal(decideConfidentialApply({ ...live, watchStatus: 200, watchOk: false }), "discard");
    assert.equal(decideConfidentialApply({ ...live, watchStatus: null, watchOk: null }), "discard");
    assert.equal(decideConfidentialApply({ ...live, watchStatus: 500, watchOk: true }), "discard");
    assert.equal(confidentialApplyBlocked(live), false);
    assert.equal(confidentialApplyBlocked({ ...live, currentGeneration: 3 }), true);
  });

  it("discards a delayed confidential response that arrives after session termination", () => {
    assert.equal(decideConfidentialApply({
      requestGeneration: 4,
      currentGeneration: 4,
      terminated: true,
      concealed: false,
      watchStatus: 200,
      watchOk: true,
    }), "discard");
  });

  it("reviews successful protected seller and administrator responses only", () => {
    assert.equal(isConfidentialDataResponse("/api/seller/orders", "GET", 200), true);
    assert.equal(isConfidentialDataResponse("/api/seller/products", "GET", 200), true);
    assert.equal(isConfidentialDataResponse("/api/seller/stripe/status", "GET", 200), true);
    assert.equal(isConfidentialDataResponse("/api/admin/sellers", "GET", 200), true);
    assert.equal(isConfidentialDataResponse("/api/orders", "GET", 200), true);
    assert.equal(isConfidentialDataResponse("/api/visits", "GET", 200), true);
    assert.equal(isConfidentialDataResponse("/api/buyers", "GET", 200), true);
    assert.equal(isConfidentialDataResponse("http://localhost:3109/api/seller/orders?x=1", "GET", 200), true);
    assert.equal(isConfidentialDataResponse("/api/seller/orders", "GET", 401), false);
    assert.equal(isConfidentialDataResponse("/api/seller/stripe/status", "GET", 503), false);
    assert.equal(isConfidentialDataResponse("/api/internal/session-check?watch=1", "GET", 200), false);
    assert.equal(isConfidentialDataResponse("/api/auth/session", "GET", 200), false);
    assert.equal(isConfidentialDataResponse("/api/products", "GET", 200), false);
    assert.equal(isConfidentialDataResponse("/api/products/prod-1", "GET", 200), false);
    assert.equal(isConfidentialDataResponse("/api/visit", "GET", 200), false);
  });

  it("keeps the watch interval inside the isolated idle window", () => {
    assert.equal(CONFIDENTIAL_WATCH_INTERVAL_MS, 5_000);
    assert.ok(CONFIDENTIAL_WATCH_INTERVAL_MS < 16_000);
  });

  it("adds Cookie without dropping existing vary values", () => {
    assert.equal(
      varyWithCookie("RSC, Next-Router-State-Tree, Next-Router-Prefetch, Accept-Encoding"),
      "RSC, Next-Router-State-Tree, Next-Router-Prefetch, Accept-Encoding, Cookie"
    );
    assert.equal(varyWithCookie("Cookie"), "Cookie");
    assert.equal(varyWithCookie("RSC, Cookie, Cookie"), "RSC, Cookie");
  });

  it("sets the application cache headers", () => {
    const target = headers();
    target.set("Vary", "RSC, Next-Router-State-Tree, Next-Router-Prefetch");
    applyConfidentialCacheHeaders(target);
    assert.equal(target.get("Cache-Control"), CONFIDENTIAL_CACHE_CONTROL);
    assert.equal(target.get("Pragma"), "no-cache");
    assert.equal(target.get("Expires"), "0");
    assert.equal(target.get("Vary"), "RSC, Next-Router-State-Tree, Next-Router-Prefetch, Cookie");
  });

  it("selects protected pages and APIs and leaves public routes alone", () => {
    assert.equal(isConfidentialRequest("/seller/orders", "GET"), true);
    assert.equal(isConfidentialRequest("/admin/orders?x=1", "GET"), true);
    assert.equal(isConfidentialRequest("/seller/login", "GET"), false);
    assert.equal(isConfidentialRequest("/seller/register", "GET"), false);
    assert.equal(isConfidentialRequest("/admin/login", "GET"), false);
    assert.equal(isConfidentialRequest("/api/seller/orders", "GET"), true);
    assert.equal(isConfidentialRequest("/api/orders", "GET"), true);
    assert.equal(isConfidentialRequest("/api/orders/ord-seller-a/confirm-received", "POST"), false);
    assert.equal(isConfidentialRequest("/api/orders/ord-seller-a/release-due", "POST"), false);
    assert.equal(isConfidentialRequest("/api/products/prod-1", "GET"), false);
    assert.equal(isConfidentialRequest("/api/products/prod-1", "DELETE"), true);
    assert.equal(isConfidentialRequest("/api/internal/session-check?watch=1", "GET"), true);
    assert.equal(isConfidentialRequest("/", "GET"), false);
  });

  it("reapplies application headers after a later development cache header", () => {
    installConfidentialResponseGuard(ServerResponse);
    const response = responseFor("/seller/orders");
    response.setHeader("Vary", "RSC, Next-Router-State-Tree, Next-Router-Prefetch");
    response.setHeader("Cache-Control", "no-store, must-revalidate");
    assert.equal(response.getHeader("Cache-Control"), "private, no-store");
    assert.equal(response.getHeader("Pragma"), "no-cache");
    assert.equal(response.getHeader("Expires"), "0");
    assert.equal(
      response.getHeader("Vary"),
      "RSC, Next-Router-State-Tree, Next-Router-Prefetch, Cookie"
    );

    const publicResponse = responseFor("/");
    publicResponse.setHeader("Cache-Control", "public, max-age=60");
    assert.equal(publicResponse.getHeader("Cache-Control"), "public, max-age=60");
    assert.equal(publicResponse.getHeader("Pragma"), undefined);
  });
});
