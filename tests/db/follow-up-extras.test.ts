// Follow-up extras in the database (follow-up extras design, E1-E6):
// manual items and their rights, per-member notification settings, overdue
// reminders, the morning summary and the weekly report. Local database only;
// fake names and numbers. Times are passed to queue_scheduled_mail so the
// Kuala Lumpur clock rules are tested without waiting.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import pg from "pg";
import { createHarness } from "../helpers/local.ts";

type Harness = Awaited<ReturnType<typeof createHarness>>;
type Identity = Harness["alice"];
const sha = (v: string) => createHash("sha256").update(v).digest("hex");

async function setup() {
  const h = await createHarness();
  const worker = new pg.Pool({ connectionString: process.env.WORKER_DATABASE_URL, max: 2 });
  return {
    h,
    worker,
    close: async () => {
      await worker.end();
      await h.close();
    },
  };
}
type S = Awaited<ReturnType<typeof setup>>;

const create = (h: Harness, who: Identity, a: { text?: string; contact?: string | null; due?: string | null; assignee?: string | null } = {}) =>
  h
    .sqlAsApp(who, h.orgA.id, (tx) =>
      tx.query("select app_private.follow_up_create($1,$2,$3,$4,$5) as id", [
        a.text ?? "Telefon Encik Contoh tentang sebut harga.",
        a.contact ?? null,
        a.due ?? null,
        a.assignee ?? null,
        h.namespace,
      ]),
    )
    .then((r) => r.rows[0].id as string);
const row = (h: Harness, id: string) => h.cleanup.query("select * from app.follow_up where id=$1", [id]).then((r) => r.rows[0]);
const alerts = (h: Harness, id: string) =>
  h.cleanup.query("select user_id,reason,state from app.follow_up_alert where follow_up_id=$1 order by reason,user_id", [id]).then((r) => r.rows);
const queue = (s: S, at: string, orgs: string[] | null = [s.h.orgA.id]) =>
  s.worker.query("select app_private.queue_scheduled_mail($1,$2,$3) n", [s.h.namespace, at, orgs]).then((r) => r.rows[0].n as number);
const setSwitch = (h: Harness, who: Identity, column: string, on: boolean) =>
  h.sqlAsApp(who, h.orgA.id, (tx) =>
    tx.query(
      `insert into app.member_notification(org_id,user_id,${column})values($1,$2,$3)
       on conflict(org_id,user_id)do update set ${column}=excluded.${column},revision=app.member_notification.revision+1`,
      [h.orgA.id, who.userId, on],
    ),
  );
const digests = (h: Harness) =>
  h.cleanup.query("select * from app.member_digest where org_id=$1 order by kind,user_id", [h.orgA.id]).then((r) => r.rows);
const digestPayload = async (s: S, digestId: string) => {
  const o = (await s.h.cleanup.query("select id from app.outbox where kind='member.digest' and resource_id=$1", [digestId])).rows[0];
  return (await s.worker.query("select app_private.member_digest_payload($1,$2) v", [o.id, s.h.namespace])).rows[0].v;
};
const promoteStaff = (h: Harness) => h.cleanup.query("update app.member set role='admin' where org_id=$1 and user_id=$2", [h.orgA.id, h.staff.userId]);

// Monday 30 Nov 2026 in Kuala Lumpur (UTC+8).
const MON_0830 = "2026-11-30T00:30:00Z";
const MON_2200 = "2026-11-30T14:00:00Z";
const TUE_0830 = "2026-12-01T00:30:00Z";

test("a member adds a follow-up; staff assign only themselves; no new-item email", async () => {
  const s = await setup();
  const { h } = s;
  try {
    const id = await create(h, h.staff);
    const f = await row(h, id);
    assert.equal(f.source, "manual");
    assert.equal(f.kind, "task");
    assert.deepEqual(f.details, { text: "Telefon Encik Contoh tentang sebut harga." });
    assert.equal(f.created_by, h.staff.userId);
    assert.equal(f.namespace, h.namespace);
    assert.deepEqual(await alerts(h, id), []);

    const mine = await create(h, h.staff, { assignee: h.staff.userId, text: "  Hantar katalog.  " });
    const m = await row(h, mine);
    assert.equal(m.assignee_user_id, h.staff.userId);
    assert.deepEqual(m.details, { text: "Hantar katalog." });
    assert.deepEqual(await alerts(h, mine), [], "self-assignment emails nobody");

    await assert.rejects(create(h, h.staff, { assignee: h.alice.userId }), /FORBIDDEN/);
    await assert.rejects(create(h, h.staff, { text: "   " }), /INVALID_TEXT/);
    await assert.rejects(create(h, h.staff, { text: "x".repeat(501) }), /INVALID_TEXT/);
    await assert.rejects(create(h, h.alice, { assignee: h.bob.userId }), /INVALID_ASSIGNEE/);
    const other = (await h.cleanup.query("insert into app.contact(org_id,name)values($1,'Lain Contoh')returning id", [h.orgB.id])).rows[0].id;
    await assert.rejects(create(h, h.alice, { contact: other }), /CONTACT_NOT_FOUND/);
    await assert.rejects(
      h.sqlAsApp(h.bob, h.orgB.id, (tx) => tx.query("select app_private.follow_up_create('x',null,null,null,'not-a-namespace')")),
      /INVALID_NAMESPACE/,
    );

    // The owner assigns to staff: one "assigned" email, no "new" ones.
    const given = await create(h, h.alice, { assignee: h.staff.userId, due: "2026-12-05T10:00:00Z" });
    assert.deepEqual(await alerts(h, given), [{ user_id: h.staff.userId, reason: "assigned", state: "queued" }]);
    // The agent's items cannot be made by hand, nor a task by the agent.
    await assert.rejects(
      h.cleanup.query("insert into app.follow_up(org_id,namespace,source,kind,details,created_by)values($1,$2,'manual','message','{}',$3)", [
        h.orgA.id,
        h.namespace,
        h.alice.userId,
      ]),
      /follow_up_check|follow_up_task_manual/,
    );
    // The web role cannot insert directly.
    await assert.rejects(
      h.sqlAsApp(h.alice, h.orgA.id, (tx) =>
        tx.query("insert into app.follow_up(org_id,namespace,source,kind,details,created_by)values($1,$2,'manual','task','{}',$3)", [
          h.orgA.id,
          h.namespace,
          h.alice.userId,
        ]),
      ),
      /permission denied/,
    );
    // Close and reopen work on a manual item like any other.
    await h.sqlAsApp(h.staff, h.orgA.id, (tx) => tx.query("select app_private.follow_up_close($1,1,'done',null)", [id]));
    assert.equal((await row(h, id)).state, "done");
  } finally {
    await s.close();
  }
});

test("notification settings: each member reads and writes only their own row; switches stop alerts", async () => {
  const s = await setup();
  const { h } = s;
  try {
    await setSwitch(h, h.staff, "morning", true);
    const seen = await h.sqlAsApp(h.alice, h.orgA.id, (tx) => tx.query("select user_id from app.member_notification"));
    assert.equal(seen.rowCount, 0, "the owner does not see staff's row");
    await assert.rejects(
      h.sqlAsApp(h.alice, h.orgA.id, (tx) =>
        tx.query("insert into app.member_notification(org_id,user_id,weekly)values($1,$2,false)", [h.orgA.id, h.staff.userId]),
      ),
      /row-level security/,
    );
    const changed = await h.sqlAsApp(h.alice, h.orgA.id, (tx) => tx.query("update app.member_notification set morning=false"));
    assert.equal(changed.rowCount, 0);
    const mineRow = await h.sqlAsApp(h.staff, h.orgA.id, (tx) => tx.query("select morning,weekly,new_items from app.member_notification"));
    assert.deepEqual(mineRow.rows, [{ morning: true, weekly: true, new_items: true }]);

    // The owner switches new-item emails off: an agent item queues none.
    await setSwitch(h, h.alice, "new_items", false);
    const contactId = (await h.cleanup.query("insert into app.contact(org_id,name,phone_e164)values($1,'Pemanggil Contoh','+60110000001')returning id", [h.orgA.id]))
      .rows[0].id;
    const callId = (
      await h.cleanup.query(
        `insert into app.call(org_id,namespace,location_id,agent_id,snapshot,dialled_e164,contact_id,sip_call_id,room,participant_identity,token_hash)
         values($1,$2,$3,$4,'{}','+60112223333',$5,'SCL_'||gen_random_uuid(),'room-a','sip_a',$6)returning id`,
        [h.orgA.id, h.namespace, h.orgA.locationId, h.orgA.agentId, contactId, sha(randomUUID())],
      )
    ).rows[0].id;
    const turnId = (
      await h.cleanup.query(
        "insert into app.call_turn(org_id,call_id,client_turn_id,input,state,lease_token,lease_until)values($1,$2,$3,'Hai','running',$4,now()+interval '60 seconds')returning id",
        [h.orgA.id, callId, randomUUID(), randomUUID()],
      )
    ).rows[0].id;
    await h.cleanup.query("insert into app.call_proposal(org_id,call_id,turn_id,step,kind,details)values($1,$2,$3,0,'message','{\"text\":\"Hai\"}')", [
      h.orgA.id,
      callId,
      turnId,
    ]);
    await h.cleanup.query("update app.call_turn set state='completed',completed_at=now(),revision=revision+1 where id=$1", [turnId]);
    const f = (await h.cleanup.query("select id from app.follow_up where call_id=$1", [callId])).rows[0];
    assert.deepEqual(await alerts(h, f.id), []);
  } finally {
    await s.close();
  }
});

test("overdue reminders: waking hours, once per revision, at most a day late, rechecked at send time", async () => {
  const s = await setup();
  const { h } = s;
  try {
    // Due 07:59 Kuala Lumpur on Monday, assigned to staff; another unassigned.
    const assigned = await create(h, h.alice, { assignee: h.staff.userId, due: "2026-11-29T23:59:00Z" });
    const open = await create(h, h.alice, { due: "2026-11-29T23:59:00Z" });
    const old = await create(h, h.alice, { due: "2026-11-28T23:00:00Z" });
    const later = await create(h, h.alice, { due: "2026-12-30T00:00:00Z" });
    await promoteStaff(h);

    assert.equal(await queue(s, MON_2200), 0, "no reminder at night");
    assert.equal(await queue(s, MON_0830), 3, "the assignee, and the owner and admin for the unassigned item");
    assert.deepEqual((await alerts(h, assigned)).filter((a) => a.reason === "overdue").map((a) => a.user_id), [h.staff.userId]);
    assert.deepEqual(
      (await alerts(h, open)).map((a) => a.user_id).sort(),
      [h.alice.userId, h.staff.userId].sort(),
    );
    assert.deepEqual(await alerts(h, old), [], "more than a day late: no email");
    assert.deepEqual(await alerts(h, later), []);
    assert.equal(await queue(s, "2026-11-30T00:35:00Z"), 0, "once");

    // A new due time (new revision) can remind again.
    await h.sqlAsApp(h.alice, h.orgA.id, (tx) =>
      tx.query("select app_private.follow_up_assign($1,(select revision from app.follow_up where id=$1),$2,'2026-11-30T00:10:00Z')", [assigned, h.staff.userId]),
    );
    assert.equal(await queue(s, "2026-11-30T00:40:00Z"), 1);

    // At send time: a closed item, or one whose due time changed, sends nothing.
    const outbox = (
      await h.cleanup.query(
        "select o.id from app.outbox o join app.follow_up_alert a on a.id=o.resource_id where a.follow_up_id=$1 and a.reason='overdue' and a.user_id=$2",
        [open, h.alice.userId],
      )
    ).rows[0].id;
    const ok = (await s.worker.query("select app_private.follow_up_alert_payload($1,$2) v", [outbox, h.namespace])).rows[0].v;
    assert.equal(ok.reason, "overdue");
    assert.equal(ok.source, "manual");
    assert.equal(ok.kind, "task");
    assert.ok(ok.dueAt);
    assert.ok(!JSON.stringify(ok).includes("Encik Contoh"), "no item text in the payload");
    const staffOutbox = (
      await h.cleanup.query(
        "select o.id,a.id aid from app.outbox o join app.follow_up_alert a on a.id=o.resource_id where a.follow_up_id=$1 and a.reason='overdue' and a.user_id=$2",
        [open, h.staff.userId],
      )
    ).rows[0];
    await h.sqlAsApp(h.staff, h.orgA.id, (tx) => tx.query("select app_private.follow_up_close($1,1,'done',null)", [open]));
    assert.equal((await s.worker.query("select app_private.follow_up_alert_payload($1,$2) v", [staffOutbox.id, h.namespace])).rows[0].v, null);
    assert.equal((await h.cleanup.query("select state from app.follow_up_alert where id=$1", [staffOutbox.aid])).rows[0].state, "skipped");

    // A member who switched reminders off is not queued.
    const third = await create(h, h.alice, { assignee: h.staff.userId, due: "2026-11-30T23:00:00Z" });
    await setSwitch(h, h.staff, "overdue", false);
    assert.equal(await queue(s, "2026-12-01T01:00:00Z"), 0);
    assert.deepEqual((await alerts(h, third)).filter((a) => a.reason === "overdue"), []);
  } finally {
    await s.close();
  }
});

test("morning summary: only members who switched it on, only with open items, once a day, 08:00 to 11:00", async () => {
  const s = await setup();
  const { h } = s;
  try {
    assert.equal(await queue(s, MON_0830), 0, "off by default");
    await setSwitch(h, h.staff, "morning", true);
    assert.equal(await queue(s, MON_0830), 0, "nothing open");
    await create(h, h.alice, { assignee: h.staff.userId, due: "2026-11-01T00:00:00Z" });
    await create(h, h.alice);
    assert.equal(await queue(s, MON_2200), 0, "not at night");
    assert.equal(await queue(s, "2026-11-30T03:30:00Z"), 0, "not at 11:30");
    assert.equal(await queue(s, MON_0830), 1);
    assert.equal(await queue(s, "2026-11-30T01:00:00Z"), 0, "once a day");
    // A test namespace with no organizations named queues no digest.
    await setSwitch(h, h.alice, "morning", true);
    assert.equal(await queue(s, TUE_0830, null), 0);
    assert.equal(await queue(s, TUE_0830), 2);

    const d = (await digests(h)).find((x) => x.user_id === h.staff.userId)!;
    const p = await digestPayload(s, d.id);
    assert.equal(p.kind, "morning");
    assert.deepEqual(p.counts, { open: 2, mine: 1, overdue: 1, newToday: 2 });
    assert.equal(p.orgId, h.orgA.id);
    // Switched off before sending: skipped.
    const alice = (await digests(h)).find((x) => x.user_id === h.alice.userId)!;
    await setSwitch(h, h.alice, "morning", false);
    assert.equal(await digestPayload(s, alice.id), null);
    assert.equal((await h.cleanup.query("select state from app.member_digest where id=$1", [alice.id])).rows[0].state, "skipped");
  } finally {
    await s.close();
  }
});

test("weekly report: owners and admins, Mondays 08:00 to 12:00, active workspaces, figures for the week", async () => {
  const s = await setup();
  const { h } = s;
  try {
    assert.equal(await queue(s, MON_0830), 0, "no number, no channel, no call: nothing");
    const contactId = (await h.cleanup.query("insert into app.contact(org_id,name,phone_e164)values($1,'Pemanggil Contoh','+60110000002')returning id", [h.orgA.id]))
      .rows[0].id;
    const call = async (answeredAt: string | null, afterHours: boolean) =>
      (
        await h.cleanup.query(
          `insert into app.call(org_id,namespace,location_id,agent_id,snapshot,dialled_e164,contact_id,sip_call_id,room,participant_identity,token_hash,answered_at,after_hours)
           values($1,$2,$3,$4,'{}','+60112223333',$5,'SCL_'||gen_random_uuid(),'room-a','sip_a',$6,$7,$8)returning id`,
          [h.orgA.id, h.namespace, h.orgA.locationId, h.orgA.agentId, contactId, sha(randomUUID()), answeredAt, afterHours],
        )
      ).rows[0].id as string;
    await call("2026-11-24T02:00:00Z", false);
    await call("2026-11-28T14:00:00Z", true);
    await call("2026-11-29T16:30:00Z", false); // Monday 00:30 KL: next week
    await call("2026-11-22T15:59:00Z", false); // Sunday 23:59 KL: the week before
    await call(null, false); // never answered
    // One booking follow-up made inside the week, one manual task (not counted as a request).
    const bookingCall = await call("2026-11-25T03:00:00Z", false);
    const turnId = (
      await h.cleanup.query(
        "insert into app.call_turn(org_id,call_id,client_turn_id,input,state,lease_token,lease_until)values($1,$2,$3,'Nak tempah','running',$4,now()+interval '60 seconds')returning id",
        [h.orgA.id, bookingCall, randomUUID(), randomUUID()],
      )
    ).rows[0].id;
    await h.cleanup.query(
      "insert into app.call_proposal(org_id,call_id,turn_id,step,kind,details)values($1,$2,$3,0,'booking',$4)",
      [h.orgA.id, bookingCall, turnId, JSON.stringify({ resourceId: randomUUID(), startAt: "2026-12-10T02:00:00Z", title: "Contoh" })],
    );
    await h.cleanup.query("update app.call_turn set state='completed',completed_at=now(),revision=revision+1 where id=$1", [turnId]);
    await h.cleanup.query("update app.follow_up set created_at='2026-11-25T03:01:00Z' where call_id=$1", [bookingCall]);
    await create(h, h.alice);

    assert.equal(await queue(s, TUE_0830), 0, "not on Tuesday");
    assert.equal(await queue(s, "2026-11-30T04:30:00Z"), 0, "not after 12:00");
    assert.equal(await queue(s, MON_0830), 1, "the owner only (staff gets none)");
    assert.equal(await queue(s, "2026-11-30T01:00:00Z"), 0);
    const [d] = await digests(h);
    assert.equal(d.kind, "weekly");
    assert.equal(d.user_id, h.alice.userId);
    const p = await digestPayload(s, d.id);
    assert.deepEqual(p.counts, {
      callsAnswered: 3,
      afterHours: 1,
      chatsAnswered: 0,
      bookingRequests: 1,
      messages: 0,
      handoffs: 0,
      openNow: 2,
    });
    assert.equal(p.period, "2026-11-30");
    assert.ok(!JSON.stringify(p).includes("Pemanggil"), "no customer data");

    // An admin who switched it off gets none.
    await promoteStaff(h);
    await setSwitch(h, h.staff, "weekly", false);
    assert.equal(await queue(s, "2026-12-07T00:30:00Z"), 1, "next Monday: the owner only (the Monday 00:30 call falls in that week)");
  } finally {
    await s.close();
  }
});
