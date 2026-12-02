// Hosted admin, pure parts: the JOMCALL_OPERATOR_ALLOW parser, the operator
// command's argument check, the admin's ringgit and date formatting, and the
// /admin page's gate.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { operatorAllow, operatorAllowed } from "../../packages/contracts/src/hosting.ts";
import { planOperator } from "../../scripts/hosted/operator-admin.ts";
import { klDate, klDateTime, minutes, rm } from "../../web/lib/admin-format.ts";

test("operator allow-list: off unless set, never in the mock preview, a typo closes it", () => {
  assert.equal(operatorAllow({ JOMCALL_MODE: "hosted" }), null);
  assert.equal(operatorAllow({ JOMCALL_MODE: "hosted", JOMCALL_OPERATOR_ALLOW: "  " }), null);
  assert.equal(operatorAllow({ JOMCALL_MODE: "mock", JOMCALL_OPERATOR_ALLOW: "a@example.com" }), null);
  assert.equal(operatorAllow({ JOMCALL_OPERATOR_ALLOW: "a@example.com" }), null);
  const allow = operatorAllow({ JOMCALL_MODE: "hosted", JOMCALL_OPERATOR_ALLOW: "Ops@Example.com, b@example.org" });
  assert.deepEqual([...allow!], ["ops@example.com", "b@example.org"]);
  assert.equal(operatorAllowed(allow, "OPS@example.com"), true);
  assert.equal(operatorAllowed(allow, "c@example.com"), false);
  assert.equal(operatorAllowed(allow, "opK@example.com"), false);
  assert.equal(operatorAllowed(null, "ops@example.com"), false);
  for (const bad of ["@example.com", "ops", "a@b@example.com", "ops@example.com,", "*@example.com", "ops@localhost"])
    assert.throws(
      () => operatorAllow({ JOMCALL_MODE: "local", JOMCALL_OPERATOR_ALLOW: bad }),
      /^Error: OPERATOR_ALLOW_INVALID: JOMCALL_OPERATOR_ALLOW$/,
      bad,
    );
});

test("operator command: usage and local-only checks before any connection", () => {
  const local = { LOCAL_ADMIN_DATABASE_URL: "postgresql://u:p@127.0.0.1:54622/postgres" };
  assert.throws(() => planOperator([], local), /^Error: USAGE/);
  assert.throws(() => planOperator(["add", "a@example.com"], local), /^Error: USAGE/);
  assert.throws(() => planOperator(["add", "--operator", "Me"], local), /^Error: USAGE/);
  assert.throws(
    () => planOperator(["add", "a@example.com", "--operator", "Me"], { LOCAL_ADMIN_DATABASE_URL: "postgresql://u:p@db.example.com:5432/postgres" }),
    /^Error: LOCAL_DATABASE_REQUIRED$/,
  );
  const plan = planOperator(["add", "a@example.com", "--operator", "Me"], local);
  assert.equal(plan.action, "add");
  assert.equal(plan.confirm, null);
  assert.equal(planOperator(["list"], local).action, "list");
});

test("admin formatting: ringgit from sen and Kuala Lumpur dates", () => {
  assert.equal(rm(4900), "RM 49.00");
  assert.equal(rm(-505), "−RM 5.05");
  assert.equal(rm(123456789), "RM 1,234,567.89");
  assert.equal(rm(0), "RM 0.00");
  assert.equal(klDate("2026-12-02"), "2 Dec 2026");
  // 16:30 UTC is 00:30 the next day in Kuala Lumpur.
  assert.equal(klDate("2026-12-02T16:30:00Z"), "3 Dec 2026");
  assert.equal(klDateTime("2026-12-02T16:30:00Z"), "3 Dec 2026, 00:30");
  assert.equal(klDateTime(null), "");
  assert.equal(minutes(90), "1.5");
  assert.equal(minutes(0), "0");
});

test("/admin: the mock keeps its sample, others need an operator, never a static page", () => {
  const src = readFileSync("web/app/admin/page.tsx", "utf8");
  assert.match(src, /if \(mode\(\) === "mock"\)/);
  assert.match(src, /await adminAccess\(/);
  assert.match(src, /notFound\(\)/);
  assert.match(src, /export const dynamic = "force-dynamic";/);
  assert.match(src, /index: false/);
  // Nothing in the app or the public pages links to the real admin.
  const api = readFileSync("web/lib/server/admin-api.ts", "utf8");
  assert.match(api, /if \(mode\(\) === "mock"\) throw NOT_FOUND\(\);/);
});

test("a call refused because an operator paused calls says so in English and BM", async () => {
  const { outcomeText } = await import("../../web/lib/core/call-words.ts");
  const call = { state: "refused", refusal: "CALLS_SUSPENDED", outcome: "refused" } as Parameters<typeof outcomeText>[0];
  assert.match(outcomeText(call, (en) => en), /paused calls/);
  assert.match(outcomeText(call, (_en, ms) => ms), /menghentikan sementara/);
});
