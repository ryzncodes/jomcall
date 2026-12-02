// Hosted admin, database half (20261203140000_platform_admin.sql): who may
// call the admin functions, the second factor and sign-in age, the audit, and
// that no call content can leave through them.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHarness } from "../helpers/local.ts";
import { operatorChange } from "../../scripts/hosted/operator-core.ts";

type H = Awaited<ReturnType<typeof createHarness>>;
type Actor = H["alice"];

const asUser = (h: H, who: Actor, sql: string, values: unknown[] = []) =>
  h.db.withIdentity(who, async (tx) => (await tx.query(sql, values)).rows[0]);
const setAal = (h: H, who: Actor, aal: "aal1" | "aal2") =>
  h.cleanup.query("update auth.sessions set aal=$2::auth.aal_level where id=$1", [who.sessionId, aal]);

async function withOperator(run: (h: H) => Promise<void>) {
  const h = await createHarness();
  try {
    const db = await h.cleanup.connect();
    try {
      const added = await operatorChange(db, { action: "add", email: h.bob.confirmedEmail, operator: "Test Operator" });
      assert.equal(added.outcome, "added");
    } finally {
      db.release();
    }
    await run(h);
  } finally {
    await h.cleanup.query("delete from app.platform_operator where user_id=$1", [h.bob.userId]);
    await h.close();
  }
}

test("a workspace owner who is not an operator is refused by every admin function", async () => {
  await withOperator(async (h) => {
    for (const sql of [
      "select app_private.admin_overview() v",
      "select app_private.admin_tenants('',10) v",
      `select app_private.admin_tenant('${h.orgA.id}') v`,
      "select app_private.admin_numbers() v",
      "select app_private.admin_signals(7) v",
      "select app_private.admin_usage(30) v",
      "select app_private.admin_audit(null,10) v",
    ])
      await assert.rejects(asUser(h, h.alice, sql), /OPERATOR_REQUIRED/, sql);
    assert.deepEqual((await asUser(h, h.alice, "select app_private.operator_status() s")).s, { operator: false });
  });
});

test("an operator needs a second factor and a sign-in under 12 hours old", async () => {
  await withOperator(async (h) => {
    const status = (await asUser(h, h.bob, "select app_private.operator_status() s")).s;
    assert.equal(status.operator, true);
    assert.equal(status.aal, "aal1");
    await assert.rejects(asUser(h, h.bob, "select app_private.admin_overview() v"), /OPERATOR_MFA_REQUIRED/);
    await setAal(h, h.bob, "aal2");
    const overview = (await asUser(h, h.bob, "select app_private.admin_overview() v")).v;
    assert.ok(overview.workspaces >= 2);
    await h.cleanup.query("update auth.sessions set created_at=now()-interval '13 hours' where id=$1", [h.bob.sessionId]);
    await assert.rejects(asUser(h, h.bob, "select app_private.admin_overview() v"), /OPERATOR_REAUTH/);
    await h.cleanup.query("update auth.sessions set created_at=now() where id=$1", [h.bob.sessionId]);
    // A removed operator is a stranger again.
    const db = await h.cleanup.connect();
    try {
      assert.equal((await operatorChange(db, { action: "remove", email: h.bob.confirmedEmail, operator: "Test Operator" })).outcome, "removed");
    } finally {
      db.release();
    }
    await assert.rejects(asUser(h, h.bob, "select app_private.admin_overview() v"), /OPERATOR_REQUIRED/);
  });
});

test("an operator sees any workspace's summary; opening one is audited", async () => {
  await withOperator(async (h) => {
    await setAal(h, h.bob, "aal2");
    // A refused call from a made-up caller, for the signals.
    await h.cleanup.query(
      `insert into app.call(org_id,location_id,agent_id,namespace,caller_e164,dialled_e164,sip_call_id,room,participant_identity,state,refusal,outcome,started_at,ended_at)
       values($1,$2,$3,$4,'+60123456789','+60312345678',gen_random_uuid()::text,'call-test-'||gen_random_uuid(),'sip-test','refused','CALLER_LIMIT','refused',now(),now())`,
      [h.orgA.id, h.orgA.locationId, h.orgA.agentId, h.namespace],
    );
    const list = (await asUser(h, h.bob, "select app_private.admin_tenants($1,10) v", [h.orgA.id])).v;
    assert.equal(list.length, 1);
    assert.equal(list[0].id, h.orgA.id);
    assert.equal(list[0].wallet.state, "unfunded");
    assert.equal(list[0].refused7d, 1);
    const detail = (await asUser(h, h.bob, "select app_private.admin_tenant($1) v", [h.orgA.id])).v;
    assert.deepEqual(detail.owners, [h.alice.confirmedEmail]);
    assert.deepEqual(detail.refusals7d, { CALLER_LIMIT: 1 });
    const signals = (await asUser(h, h.bob, "select app_private.admin_signals(1) v")).v;
    const mine = signals.callerLimit.find((r: { orgId: string }) => r.orgId === h.orgA.id);
    assert.equal(mine.caller, "+6012*****89");
    assert.doesNotMatch(JSON.stringify(signals), /\+60123456789/);
    // Unmask (owner, Q4): by call id, one number, audited without the number.
    assert.match(mine.ref, /^[0-9a-f-]{36}$/);
    await assert.rejects(asUser(h, h.alice, "select app_private.admin_unmask_caller($1) v", [mine.ref]), /OPERATOR_REQUIRED/);
    const shown = (await asUser(h, h.bob, "select app_private.admin_unmask_caller($1) v", [mine.ref])).v;
    assert.deepEqual(shown, { caller: "+60123456789" });
    const reveal = (await h.cleanup.query("select * from app.platform_audit where action='admin.signals.caller_unmasked' and target_id=$1", [mine.ref])).rows;
    assert.equal(reveal.length, 1);
    assert.equal(reveal[0].org_id, h.orgA.id);
    assert.equal(reveal[0].target_type, "call");
    assert.doesNotMatch(JSON.stringify(reveal[0]), /123456789/);
    await assert.rejects(asUser(h, h.bob, "select app_private.admin_unmask_caller(gen_random_uuid()) v"), /NOT_FOUND/);
    await setAal(h, h.bob, "aal1");
    await assert.rejects(asUser(h, h.bob, "select app_private.admin_unmask_caller($1) v", [mine.ref]), /OPERATOR_MFA_REQUIRED/);
    await setAal(h, h.bob, "aal2");
    const audit = (await asUser(h, h.bob, "select app_private.admin_audit(null,10) v")).v;
    assert.equal(audit[0].action, "admin.signals.caller_unmasked");
    assert.equal(audit[1].action, "admin.tenant.viewed");
    assert.equal(audit[1].orgId, h.orgA.id);
    assert.equal(audit[1].operator, h.bob.confirmedEmail);
    assert.equal(audit[2].action, "operator.added");
    await assert.rejects(asUser(h, h.bob, "select app_private.admin_signals(31) v"), /INVALID_RANGE/);
    await assert.rejects(asUser(h, h.bob, "select app_private.admin_usage(0) v"), /INVALID_RANGE/);
    const usage = (await asUser(h, h.bob, "select app_private.admin_usage(7) v")).v;
    assert.equal(usage.byDay.length, 7);
  });
});

test("the platform audit cannot be changed or removed, even by the migration login", async () => {
  await withOperator(async (h) => {
    const id = (await h.cleanup.query("select id from app.platform_audit where target_id=$1 limit 1", [h.bob.userId])).rows[0].id;
    await assert.rejects(h.cleanup.query("update app.platform_audit set action='x.y.z' where id=$1", [id]), /PLATFORM_AUDIT_APPEND_ONLY/);
    await assert.rejects(h.cleanup.query("delete from app.platform_audit where id=$1", [id]), /PLATFORM_AUDIT_APPEND_ONLY/);
  });
});

test("the operator command needs a confirmed account and refuses a bad operator name", async () => {
  await withOperator(async (h) => {
    const db = await h.cleanup.connect();
    try {
      assert.deepEqual(await operatorChange(db, { action: "add", email: "nobody-" + h.namespace + "@example.invalid", operator: "Test" }), {
        outcome: "refused",
        code: "NO_ACCOUNT",
      });
      assert.equal((await operatorChange(db, { action: "add", email: h.bob.confirmedEmail, operator: "X" })).outcome, "refused");
      assert.equal((await operatorChange(db, { action: "add", email: h.bob.confirmedEmail.toUpperCase(), operator: "Test" })).outcome, "unchanged");
      assert.deepEqual(await operatorChange(db, { action: "remove", email: h.alice.confirmedEmail, operator: "Test" }), {
        outcome: "refused",
        code: "NOT_OPERATOR",
      });
    } finally {
      db.release();
    }
  });
});

test("no app role reads the operator or audit tables directly, and the platform role cannot read call content", async () => {
  const h = await createHarness();
  try {
    const q = (sql: string) => h.cleanup.query(sql).then((r) => r.rows[0]);
    for (const role of ["jomcall_app", "jomcall_agent", "jomcall_worker"])
      for (const table of ["app.platform_operator", "app.platform_audit"])
        assert.equal((await q(`select has_table_privilege('${role}','${table}','select') v`)).v, false, `${role} ${table}`);
    for (const table of ["app.call_turn", "app.call_proposal", "app.call_summary", "app.conversation_message", "app.contact", "app.contact_note"]) {
      const exists = (await q(`select to_regclass('${table}') is not null v`)).v;
      if (exists) assert.equal((await q(`select has_table_privilege('jomcall_platform','${table}','select') v`)).v, false, table);
    }
    for (const column of ["snapshot", "room", "token_hash", "contact_id", "pending_readback", "sip_call_id"])
      assert.equal((await q(`select has_column_privilege('jomcall_platform','app.call','${column}','select') v`)).v, false, column);
    // Every admin function is the platform role's and starts with the check.
    const fns = (
      await h.cleanup.query(
        `select p.proname,p.proowner::regrole::text owner,pg_get_functiondef(p.oid) def from pg_proc p
         join pg_namespace n on n.oid=p.pronamespace where n.nspname='app_private'
         and p.proname in('admin_overview','admin_tenants','admin_tenant','admin_tenant_line','admin_numbers','admin_signals','admin_usage','admin_audit','admin_unmask_caller')`,
      )
    ).rows;
    assert.ok(fns.length >= 8);
    for (const f of fns) {
      assert.equal(f.owner, "jomcall_platform", f.proname);
      if (f.proname !== "admin_tenant_line") assert.match(f.def, /require_operator\(\)/, f.proname);
      assert.doesNotMatch(f.def, /call_turn|call_proposal|call_summary|conversation_message|contact_note|app\.contact\b/, f.proname);
    }
  } finally {
    await h.close();
  }
});

test("the migration names no call content table", () => {
  const sql = readFileSync("supabase/migrations/20261203140000_platform_admin.sql", "utf8").replace(/^--.*$/gm, "");
  assert.doesNotMatch(sql, /call_turn|call_proposal|call_summary|conversation_message|contact_note|app\.contact\b/);
});
