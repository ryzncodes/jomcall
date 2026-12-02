import { test } from "node:test";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import pg from "pg";
import { createHarness } from "../helpers/local.ts";
import { operatorPlan } from "../../scripts/billing/plan-admin.ts";
import { chargePlanPeriod } from "../../packages/billing/src/plans.ts";
import { operatorAssignNumber } from "../../scripts/hosted/phone-assign-core.ts";
import { planAssign } from "../../scripts/hosted/phone-assign.ts";

// The operator's assign command (scripts/hosted/phone-assign.ts) puts a
// bought number on a workspace only when its plan covers one more number.
// Made-up numbers, random per run: the active-number index spans the whole
// shared local database.
const fakeNumber = () => "+6039" + String(randomInt(0, 10_000_000)).padStart(7, "0");
async function setup() {
  const h = await createHarness();
  const db = await h.cleanup.connect();
  const adjust = (org: string, sen: number) =>
    h.cleanup.query("select app_private.admin_adjust($1,$2,'Test credit','Test operator',$3)", [org, sen, "test-" + randomUUID()]);
  const assign = (org: string, e164: string, label = "Kedai Contoh") => operatorAssignNumber(db, { org, e164, label, operator: "Test operator" });
  const numbers = async (org: string) =>
    (await h.cleanup.query("select e164,active,label from app.phone_number where org_id=$1 order by created_at", [org])).rows;
  const audit = async (org: string) =>
    (await h.cleanup.query("select metadata from app.audit_log where org_id=$1 and action='phone_number.assigned_by_operator' order by created_at", [org])).rows.map(
      (r) => r.metadata,
    );
  const close = async () => {
    db.release();
    await h.close();
  };
  return { h, db, adjust, assign, numbers, audit, close };
}

test("assign: refused without a plan or on pay as you go, and nothing is written", async () => {
  const { h, db, adjust, assign, numbers, audit, close } = await setup();
  try {
    const n = fakeNumber();
    assert.deepEqual(await assign(h.orgA.id, n), { outcome: "refused", code: "PLAN_REQUIRED", plan: "payg", phoneNumbers: 0, activeNumbers: 0 });
    await adjust(h.orgA.id, 6000);
    assert.equal((await operatorPlan(db, h.orgA.id, "payg", "Test operator")).outcome, "unchanged");
    assert.deepEqual(await assign(h.orgA.id, n), { outcome: "refused", code: "PLAN_REQUIRED", plan: "payg", phoneNumbers: 0, activeNumbers: 0 });
    assert.deepEqual(await numbers(h.orgA.id), []);
    assert.deepEqual(await audit(h.orgA.id), []);
  } finally {
    await close();
  }
});

test("assign: Starter covers one number; it answers the open request; a second is refused; a repeat is unchanged", async () => {
  const { h, db, adjust, assign, numbers, audit, close } = await setup();
  try {
    const org = h.orgA.id;
    await adjust(org, 6000);
    assert.equal((await operatorPlan(db, org, "starter", "Test operator")).outcome, "started");
    await h.cleanup.query("insert into app.phone_number_request(org_id,area,requested_by)values($1,'penang',$2)", [org, h.alice.userId]);
    const first = fakeNumber();
    const out = await assign(org, first);
    assert.ok(out.outcome === "assigned");
    assert.deepEqual([out.e164, out.plan, out.phoneNumbers, out.activeNumbers, out.request], [first, "starter", 1, 1, "ready"]);
    const row = (await h.cleanup.query("select location_id,agent_id from app.phone_number where e164=$1 and active", [first])).rows[0];
    assert.deepEqual([row.location_id, row.agent_id], [h.orgA.locationId, h.orgA.agentId]);
    const again = await assign(org, first);
    assert.equal(again.outcome, "unchanged");
    const second = fakeNumber();
    assert.deepEqual(await assign(org, second), { outcome: "refused", code: "NUMBER_LIMIT", plan: "starter", phoneNumbers: 1, activeNumbers: 1 });
    assert.deepEqual(await numbers(org), [{ e164: first, active: true, label: "Kedai Contoh" }]);
    assert.deepEqual(await audit(org), [{ e164: first, plan: "starter", outcome: "assigned", operator: "Test operator" }]);
    // Switched off on the Phone numbers screen, then assigned again: the same row comes back on.
    await h.cleanup.query("update app.phone_number set active=false where e164=$1 and org_id=$2", [first, org]);
    assert.equal((await assign(org, first, "Kedai Contoh 2")).outcome, "reactivated");
    assert.deepEqual(await numbers(org), [{ e164: first, active: true, label: "Kedai Contoh 2" }]);
  } finally {
    await close();
  }
});

test("assign: a number active in another workspace is refused; an unpaid plan in grace still covers its number", async () => {
  const { h, db, adjust, assign, numbers, close } = await setup();
  const worker = new pg.Pool({ connectionString: process.env.WORKER_DATABASE_URL, max: 1 });
  try {
    await adjust(h.orgA.id, 6000);
    await operatorPlan(db, h.orgA.id, "starter", "Test operator");
    const n = fakeNumber();
    assert.equal((await assign(h.orgA.id, n)).outcome, "assigned");
    // B on Starter with an empty wallet: its first period is unpaid, in grace.
    await h.cleanup.query("insert into app.org_plan(org_id,plan_code,anchor_date)values($1,'starter',(now() at time zone 'Asia/Kuala_Lumpur')::date)", [h.orgB.id]);
    assert.equal((await chargePlanPeriod(worker, h.orgB.id)).periodState, "unpaid");
    assert.deepEqual(await assign(h.orgB.id, n), { outcome: "refused", code: "NUMBER_IN_USE" });
    assert.deepEqual(await numbers(h.orgB.id), []);
    assert.equal((await assign(h.orgB.id, fakeNumber())).outcome, "assigned");
  } finally {
    await worker.end();
    await close();
  }
});

test("assign: bad input is refused before the database is touched", async () => {
  const { h, assign, close } = await setup();
  try {
    assert.deepEqual(await assign(h.orgA.id, "0312345678"), { outcome: "refused", code: "INVALID_NUMBER" });
    assert.deepEqual(await assign("not-an-id", fakeNumber()), { outcome: "refused", code: "NOT_FOUND" });
    assert.deepEqual(await assign(randomUUID(), fakeNumber()), { outcome: "refused", code: "NOT_FOUND" });
    assert.deepEqual(await assign(h.orgA.id, fakeNumber(), "x".repeat(81)), { outcome: "refused", code: "INVALID_LABEL" });
  } finally {
    await close();
  }
});

test("assign command: local database only without --target; hosted needs the release settings", () => {
  const base = ["--org", randomUUID(), "--number", "+60312345678", "--operator", "Test operator"];
  assert.throws(() => planAssign(["--org", "x"], {}), /^Error: USAGE/);
  assert.throws(() => planAssign(base, {}), /LOCAL_DATABASE_REQUIRED/);
  assert.throws(() => planAssign(base, { LOCAL_ADMIN_DATABASE_URL: "postgresql://postgres:x@db.example.test:5432/postgres" }), /LOCAL_DATABASE_REQUIRED/);
  const local = planAssign([...base, "--label", "Kedai"], { LOCAL_ADMIN_DATABASE_URL: "postgresql://postgres:x@127.0.0.1:54622/postgres" });
  assert.equal(local.confirm, null);
  assert.equal(local.input.label, "Kedai");
  const hex = "cd".repeat(32);
  const env = {
    HOSTED_TARGET: "staging",
    JOMCALL_DATABASE_HOSTS: "db.staging.example.test",
    HOSTED_ADMIN_DATABASE_URL: "postgresql://postgres:ADMINSECRET@db.staging.example.test:5432/postgres",
    HOSTED_APP_PASSWORD: hex,
    HOSTED_WORKER_PASSWORD: hex,
    HOSTED_QUEUE_PASSWORD: hex,
    HOSTED_AGENT_PASSWORD: hex,
  };
  assert.throws(() => planAssign([...base, "--target", "prod"], env), /TARGET_MISMATCH/);
  assert.throws(() => planAssign([...base, "--target"], env), /TARGET_REQUIRED/);
  const hosted = planAssign([...base, "--target", "staging"], env);
  assert.deepEqual(hosted.confirm, { phrase: "staging db.staging.example.test", host: "db.staging.example.test", target: "staging" });
  assert.deepEqual((hosted.connection as { ssl?: unknown }).ssl, { rejectUnauthorized: true });
});
