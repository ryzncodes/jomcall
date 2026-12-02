import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createHarness } from "../helpers/local.ts";
import { createApiHarness } from "../helpers/api.ts";
import { fakeWebhook } from "../../packages/billing/src/fake.ts";
import { failureLimiter } from "../../web/lib/server/webhook-limit.ts";

// The payment webhook counts refused deliveries per caller address and
// answers 429 after 10 in a minute; a delivery whose signature verifies is
// never counted or refused (billing design §11). Each test uses its own
// made-up addresses: the counters live in the web process for the whole run.
const hook = "/api/billing/webhook/fake";
const ip = () => `198.51.100.${Math.floor(Math.random() * 200) + 1}-${randomUUID().slice(0, 8)}`;

test("limiter: ten refusals block the key until the window ends; other keys are untouched", () => {
  let t = 0;
  const l = failureLimiter({ now: () => t });
  for (let i = 0; i < 9; i++) l.fail("a");
  assert.equal(l.blocked("a"), false);
  l.fail("a");
  assert.equal(l.blocked("a"), true);
  assert.equal(l.blocked("b"), false);
  t = 60_000;
  assert.equal(l.blocked("a"), true, "the window includes its last millisecond");
  t = 60_001;
  assert.equal(l.blocked("a"), false);
  l.fail("a");
  assert.equal(l.blocked("a"), false, "a new window starts from zero");
});

test("limiter: never holds more than its key limit", () => {
  let t = 0;
  const l = failureLimiter({ now: () => t, maxKeys: 3, limit: 1 });
  for (const k of ["a", "b", "c", "d"]) l.fail(k);
  assert.equal(l.blocked("a"), false, "the oldest live key was dropped");
  assert.equal(l.blocked("d"), true);
  t = 120_000;
  l.fail("e");
  assert.equal(l.blocked("b") || l.blocked("c") || l.blocked("d"), false);
});

test("webhook: forged deliveries are refused and then limited; signed ones from another address all settle", async () => {
  process.env.JOMCALL_PAYMENT_PROVIDER = "fake";
  const h = await createHarness(),
    api = await createApiHarness(h);
  try {
    const attacker = ip(),
      provider = ip(),
      busy = ip();
    const good = (n: number) => fakeWebhook({ event: "payment.captured", orderId: "order_fake" + String(n).padStart(10, "0"), amountSen: 2000 });
    const send = (from: string, d: ReturnType<typeof fakeWebhook>, signature = d.signature) =>
      api.post(hook, d.body, "application/json", { "x-razorpay-signature": signature, "x-real-ip": from });
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await send(attacker, good(i), "0".repeat(64))).status);
    assert.deepEqual(statuses, [...Array(10).fill(401), 429, 429]);
    // Even a correctly signed delivery from the limited address waits out the window.
    assert.equal((await send(attacker, good(99))).status, 429);
    // The provider's burst from its own address: more than the limit, all accepted.
    for (let i = 0; i < 15; i++) assert.equal((await send(provider, good(100 + i))).status, 200);
    // Oversized and non-JSON bodies count too.
    assert.equal((await api.post(hook, "x".repeat(65 * 1024), "application/json", { "x-real-ip": busy })).status, 413);
    const form = good(1);
    assert.equal((await api.post(hook, form.body, "application/x-www-form-urlencoded", { "x-razorpay-signature": form.signature, "x-real-ip": busy })).status, 400);
    for (let i = 0; i < 7; i++) assert.equal((await send(busy, good(i), "0".repeat(64))).status, 401);
    // Nine refusals, then verified deliveries: they settle and are not counted.
    for (let i = 0; i < 20; i++) assert.equal((await send(busy, good(200 + i))).status, 200);
    assert.equal((await send(busy, good(1), "0".repeat(64))).status, 401, "the tenth refusal");
    assert.equal((await send(busy, good(300))).status, 429);
    // An unknown provider path is a 404 before anything is counted.
    const other = ip();
    for (let i = 0; i < 12; i++) assert.equal((await api.post("/api/billing/webhook/curlec", "{}", "application/json", { "x-real-ip": other })).status, 404);
    assert.equal((await send(other, good(400))).status, 200);
  } finally {
    await api.close();
    await h.close();
    delete process.env.JOMCALL_PAYMENT_PROVIDER;
  }
});
