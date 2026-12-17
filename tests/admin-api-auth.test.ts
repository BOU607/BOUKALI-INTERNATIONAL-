import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { administratorAccessDecision } from "../lib/admin-api-access.ts";

describe("administrator API access", () => {
  it("rejects an anonymous caller before looking at a resource", () => {
    assert.equal(administratorAccessDecision(undefined, false), "unauthenticated");
  });

  it("rejects each fictional seller even when a role is present", () => {
    assert.equal(administratorAccessDecision("seller", true), "forbidden");
    assert.equal(administratorAccessDecision("seller", true), "forbidden");
  });

  it("allows only an authenticated administrator", () => {
    assert.equal(administratorAccessDecision("admin", true), "allowed");
    assert.equal(administratorAccessDecision("admin", false), "unauthenticated");
  });
});
