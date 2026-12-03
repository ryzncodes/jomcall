// Hosted admin, write actions (20261203170100_platform_admin_writes.sql):
// assign a number and pause or resume calls. Both need an operator with a
// second factor, both are audited twice (platform and workspace), and the
// number rules match the operator command (scripts/hosted/phone-assign-core.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { createHarness } from "../helpers/local.ts";
import { operatorChange } from "../../scripts/hosted/operator-core.ts";
import { operatorPlan } from "../../scripts/billing/plan-admin.ts";
import { operatorAssignNumber } from "../../scripts/hosted/phone-assign-core.ts";

type H = Awaited<ReturnType<typeof createHarness>>;
type Actor = H["alice"];
// Made-up numbers, random per run: the active-number index spans the whole
// shared local database.
const fakeNumber = () => "+6039" + String(randomInt(0, 10_000_000)).padStart(7, "0");

const asUser = (h: H, who: Actor, sql: string, values: unknown[] = []) =>
  h.db.withIdentity(who, async (tx) => (await tx.query(sql, values)).rows[0]?.v);

async function withOperator(run: (h: H, assign: (org: string, e164: string, label?: string) => Promise<Record<string, unknown>>) => Promise<void>) {
  const h = await createHarness();
  try {
    const db = await h.cleanup.connect();
    try {
      assert.equal((await operatorChange(db, { action: "add", email: h.bob.confirmedEmail, operator: "Test Operator" })).outcome, "added");
    } finally {
      db.release();
    }
    await h.cleanup.query("update auth.sessions set aal='aal2' where id=$1", [h.bob.sessionId]);
    const assign = (org: string, e164: string, label = "Kedai Contoh") =>
      asUser(h, h.bob, "select app_private.admin_assign_number($1,$2,$3) v", [org, e164, label]);
    await run(h, assign);
  } finally {
    await h.cleanup.query("delete from app.platform_operator where user_id=$1", [h.bob.userId]);
    await h.close();
  }
}

const starter = async (h: H, org: string) => {
  await h.cleanup.query("select app_private.admin_adjust($1,6000,'Test credit','Test operator',$2)", [org, "test-" + randomUUID()]);
  const db = await h.cleanup.connect();
  try {
    assert.equal((await operatorPlan(db, org, "starter", "Test operator")).outcome, "started");
  } finally {
    db.release();
  }
};
const platformAudit = async (h: H, org: string, action: string) =>
  (await h.cleanup.query("select metadata from app.platform_audit where org_id=$1 and action=$2 order by at", [org, action])).rows.map((r) => r.metadata);
const workspaceAudit = async (h: H, org: string, action: string) =>
  (await h.cleanup.query("select metadata from app.audit_log where org_id=$1 and action=$2 order by created_at", [org, action])).rows.map((r) => r.metadata);

test("a workspace owner cannot assign numbers or pause calls; an operator needs the second factor", async () => {
  await withOperator(async (h) => {
    await assert.rejects(asUser(h, h.alice, "select app_private.admin_assign_number($1,$2,'x') v", [h.orgA.id, fakeNumber()]), /OPERATOR_REQUIRED/);
    await assert.rejects(asUser(h, h.alice, "select app_private.admin_set_calls_paused($1,true,'abuse') v", [h.orgA.id]), /OPERATOR_REQUIRED/);
    await h.cleanup.query("update auth.sessions set aal='aal1' where id=$1", [h.bob.sessionId]);
    await assert.rejects(asUser(h, h.bob, "select app_private.admin_set_calls_paused($1,true,'abuse') v", [h.orgA.id]), /OPERATOR_MFA_REQUIRED/);
    assert.equal((await h.cleanup.query("select calls_suspended_at from app.organization where id=$1", [h.orgA.id])).rows[0].calls_suspended_at, null);
  });
});

test("assign: plan rules as the operator command, both audits, and refusals write nothing", async () => {
  await withOperator(async (h, assign) => {
    const org = h.orgA.id;
    const n = fakeNumber();
    assert.deepEqual(await assign(org, n), { outcome: "refused", code: "PLAN_REQUIRED", plan: "payg", phoneNumbers: 0, activeNumbers: 0 });
    assert.deepEqual(await platformAudit(h, org, "admin.number.assigned"), []);
    await assert.rejects(assign(org, "0123"), /INVALID_NUMBER/);
    await assert.rejects(assign(org, n, "x".repeat(81)), /INVALID_LABEL/);
    await assert.rejects(assign(randomUUID(), n), /NOT_FOUND/);
    await starter(h, org);
    const out = await assign(org, n);
    assert.equal(out.outcome, "assigned");
    assert.equal(out.plan, "starter");
    assert.equal(out.activeNumbers, 1);
    assert.deepEqual(await platformAudit(h, org, "admin.number.assigned"), [{ outcome: "assigned", plan: "starter" }]);
    assert.deepEqual(await workspaceAudit(h, org, "phone_number.assigned_by_operator"), [
      { e164: n, plan: "starter", outcome: "assigned", operator: "JomCall operations" },
    ]);
    assert.equal((await assign(org, n)).outcome, "unchanged");
    assert.equal((await assign(org, fakeNumber())).code, "NUMBER_LIMIT");
    // A number held by another workspace is refused there.
    await starter(h, h.orgB.id);
    assert.equal((await assign(h.orgB.id, n)).code, "NUMBER_IN_USE");
    // Switched off, then assigned again: the same row comes back on.
    await h.cleanup.query("update app.phone_number set active=false where e164=$1 and org_id=$2", [n, org]);
    assert.equal((await assign(org, n)).outcome, "reactivated");
    assert.equal((await h.cleanup.query("select count(*)::int c from app.phone_number where e164=$1", [n])).rows[0].c, 1);
  });
});

test("assign: the admin function and the operator command write the same number row", async () => {
  await withOperator(async (h, assign) => {
    const viaAdmin = fakeNumber();
    const viaCommand = fakeNumber();
    await starter(h, h.orgA.id);
    await starter(h, h.orgB.id);
    assert.equal((await assign(h.orgA.id, viaAdmin, "Kaunter")).outcome, "assigned");
    const db = await h.cleanup.connect();
    try {
      assert.equal((await operatorAssignNumber(db, { org: h.orgB.id, e164: viaCommand, label: "Kaunter", operator: "Test operator" })).outcome, "assigned");
    } finally {
      db.release();
    }
    const row = async (e164: string, org: string) => {
      const r = (
        await h.cleanup.query(
          `select n.label,n.active,n.revision,(n.location_id=(select l.id from app.location l where l.org_id=n.org_id and l.primary_location order by l.created_at limit 1)) main_branch,
                  (n.agent_id=(select a.id from app.agent a where a.org_id=n.org_id order by (a.published_version_id is null),a.created_at,a.id limit 1)) first_agent
           from app.phone_number n where n.e164=$1 and n.org_id=$2`,
          [e164, org],
        )
      ).rows[0];
      return r;
    };
    assert.deepEqual(await row(viaAdmin, h.orgA.id), await row(viaCommand, h.orgB.id));
    assert.deepEqual(await row(viaAdmin, h.orgA.id), { label: "Kaunter", active: true, revision: 1, main_branch: true, first_agent: true });
  });
});

test("pause and resume calls: both audits, the reason stays in the platform audit, repeats change nothing", async () => {
  await withOperator(async (h) => {
    const org = h.orgA.id;
    const set = (paused: boolean, reason = "") => asUser(h, h.bob, "select app_private.admin_set_calls_paused($1,$2,$3) v", [org, paused, reason]);
    await assert.rejects(set(true, "x"), /INVALID_REASON/);
    const paused = await set(true, "Abuse report from carrier");
    assert.equal(paused.outcome, "paused");
    assert.ok(paused.callsPausedAt);
    assert.notEqual((await h.cleanup.query("select calls_suspended_at from app.organization where id=$1", [org])).rows[0].calls_suspended_at, null);
    assert.equal((await set(true, "again")).outcome, "unchanged");
    assert.deepEqual(await platformAudit(h, org, "admin.calls.paused"), [{ reason: "Abuse report from carrier" }]);
    assert.deepEqual(await workspaceAudit(h, org, "calls.paused_by_operator"), [{}]);
    const resumed = await set(false);
    assert.deepEqual(resumed, { outcome: "resumed", callsPausedAt: null });
    assert.equal((await set(false)).outcome, "unchanged");
    assert.deepEqual(await platformAudit(h, org, "admin.calls.resumed"), [{}]);
    assert.deepEqual(await workspaceAudit(h, org, "calls.resumed_by_operator"), [{}]);
    await assert.rejects(asUser(h, h.bob, "select app_private.admin_set_calls_paused($1,true,'abuse') v", [randomUUID()]), /NOT_FOUND/);
  });
});

test("the write functions are the platform role's, start with the operator check and name no call content", async () => {
  const h = await createHarness();
  try {
    const fns = (
      await h.cleanup.query(
        `select p.proname,p.proowner::regrole::text owner,pg_get_functiondef(p.oid) def from pg_proc p
         join pg_namespace n on n.oid=p.pronamespace where n.nspname='app_private' and p.proname in('admin_assign_number','admin_set_calls_paused')`,
      )
    ).rows;
    assert.equal(fns.length, 2);
    for (const f of fns) {
      assert.equal(f.owner, "jomcall_platform", f.proname);
      assert.match(f.def, /require_operator\(\)/, f.proname);
      assert.match(f.def, /platform_audit_write/, f.proname);
      assert.doesNotMatch(f.def, /call_turn|call_proposal|call_summary|conversation_message|contact_note|app\.contact\b/, f.proname);
    }
    assert.equal((await h.cleanup.query("select has_schema_privilege('jomcall_platform','app_private','create') v")).rows[0].v, false);
    for (const [table, priv] of [["app.organization", "insert"], ["app.phone_number", "delete"], ["app.wallet_ledger", "insert"], ["app.audit_log", "update"]])
      assert.equal((await h.cleanup.query(`select has_table_privilege('jomcall_platform','${table}','${priv}') v`)).rows[0].v, false, `${table} ${priv}`);
  } finally {
    await h.close();
  }
});
