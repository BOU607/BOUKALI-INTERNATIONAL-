import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadAdminOrders, ordersSummary } from "../lib/admin-orders-view.ts";

const fictionalOrder = {
  id: "ord-fictional",
  items: [{ productId: "lamp", name: "Fictional Lamp", price: 12, quantity: 2, image: "" }],
  total: 24,
  customer: { name: "Casey Example", email: "casey.buyer@example.test", address: "10 Fictional Lane" },
  status: "paid",
  createdAt: "2026-02-01T00:00:00.000Z",
};

function jsonResponse(status: number, body: unknown) {
  return async () => new Response(JSON.stringify(body), { status });
}

describe("administrator orders view", () => {
  it("accepts a valid array of fictional orders", async () => {
    const result = await loadAdminOrders(jsonResponse(200, [fictionalOrder]));
    const summary = ordersSummary(result);
    assert.equal(result.ok, true);
    assert.deepEqual(summary, { state: "ready", total: 24, count: 1 });
  });

  it("treats an empty array as an empty ledger", async () => {
    const result = await loadAdminOrders(jsonResponse(200, []));
    assert.deepEqual(ordersSummary(result), { state: "empty" });
    assert.equal("total" in ordersSummary(result), false);
  });

  it("does not turn an unauthorized response into zero sales", async () => {
    const result = await loadAdminOrders(jsonResponse(401, { error: "Unauthorized" }));
    const summary = ordersSummary(result);
    assert.deepEqual(summary, { state: "unavailable", failure: "unauthorized" });
    assert.equal("total" in summary, false);
  });

  it("does not turn a forbidden response into zero sales", async () => {
    const result = await loadAdminOrders(jsonResponse(403, { error: "Forbidden" }));
    assert.deepEqual(ordersSummary(result), { state: "unavailable", failure: "forbidden" });
  });

  it("does not turn an internal server error into zero sales", async () => {
    const result = await loadAdminOrders(async () => new Response("Internal Server Error", { status: 500 }));
    assert.deepEqual(ordersSummary(result), { state: "unavailable", failure: "server" });
  });

  it("rejects an unexpected JSON object", async () => {
    const result = await loadAdminOrders(jsonResponse(200, { orders: [fictionalOrder] }));
    const summary = ordersSummary(result);
    assert.deepEqual(summary, { state: "unavailable", failure: "invalid" });
    assert.equal("total" in summary, false);
  });

  it("rejects invalid JSON", async () => {
    const result = await loadAdminOrders(async () => new Response("<html>not json</html>", { status: 200 }));
    assert.deepEqual(ordersSummary(result), { state: "unavailable", failure: "invalid" });
  });

  it("reports a network connection failure without a total", async () => {
    const result = await loadAdminOrders(async () => {
      throw new Error("connection refused");
    });
    const summary = ordersSummary(result);
    assert.deepEqual(summary, { state: "unavailable", failure: "network" });
    assert.equal("total" in summary, false);
  });
});
