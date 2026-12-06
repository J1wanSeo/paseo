import { expect, test } from "vitest";
import { LocalChangeClaims } from "./local-change-claims.js";

test("grants each batch once per daemon", () => {
  const claims = new LocalChangeClaims();
  claims.record("batch-1");
  expect(claims.claim("batch-1", "srv-a")).toBe(true);
  expect(claims.claim("batch-1", "srv-a")).toBe(false);
  expect(claims.claim("batch-1", "srv-b")).toBe(true);
  expect(claims.claim("never-sent", "srv-a")).toBe(false);
});

test("forgets batches after five minutes", () => {
  let clock = 0;
  const claims = new LocalChangeClaims(() => clock);
  claims.record("old");
  clock = 5 * 60 * 1000 + 1;
  claims.record("new");
  expect(claims.claim("old", "srv-a")).toBe(false);
  expect(claims.claim("new", "srv-a")).toBe(true);
});
