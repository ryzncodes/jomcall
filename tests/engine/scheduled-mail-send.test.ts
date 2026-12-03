import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createHarness } from "../helpers/local.ts";
import { Engine } from "../../engine/src/engine.ts";
import { FakeSender } from "../../engine/src/mail.ts";

// The engine queues and sends the scheduled follow-up emails (follow-up
// extras design, E6) through the outbox, once, with no customer data.
process.env.NODE_ENV = "test";
const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const SECRET = { name: "Pemanggil Rahsia", phone: "+60123335555", text: "Kod pintu QZX-4417" };

test("overdue reminder, morning summary and weekly report are sent once each", async () => {
  const h = await createHarness();
  try {
    // A contact, an answered call last week, and an overdue manual item.
    const contactId = (
      await h.cleanup.query("insert into app.contact(org_id,name,phone_e164)values($1,$2,$3)returning id", [h.orgA.id, SECRET.name, SECRET.phone])
    ).rows[0].id;
    await h.cleanup.query(
      `insert into app.call(org_id,namespace,location_id,agent_id,snapshot,dialled_e164,contact_id,sip_call_id,room,participant_identity,token_hash,answered_at)
       values($1,$2,$3,$4,'{}','+60112223333',$5,'SCL_'||gen_random_uuid(),'room-a','sip_a',$6,'2026-11-25T02:00:00Z')`,
      [h.orgA.id, h.namespace, h.orgA.locationId, h.orgA.agentId, contactId, sha(randomUUID())],
    );
    const itemId = (
      await h.sqlAsApp(h.alice, h.orgA.id, (tx) =>
        tx.query("select app_private.follow_up_create($1,$2,$3,$4,$5) id", [SECRET.text, contactId, "2026-11-30T00:00:00Z", h.staff.userId, h.namespace]),
      )
    ).rows[0].id as string;
    await h.sqlAsApp(h.staff, h.orgA.id, (tx) =>
      tx.query("insert into app.member_notification(org_id,user_id,morning)values($1,$2,true)", [h.orgA.id, h.staff.userId]),
    );
    const mail = new FakeSender();
    const at = "2026-11-30T00:30:00Z"; // Monday 08:30, Kuala Lumpur
    const engine = await Engine.create(h.namespace, {
      mail,
      plans: { firstAfterMs: 3_600_000, notify: async () => {} },
      scheduledMail: {
        firstAfterMs: 0,
        everyMs: 0,
        queue: async (pool, ns) => {
          await pool.query("select app_private.queue_scheduled_mail($1,$2,$3)", [ns, at, [h.orgA.id]]);
        },
      },
    });
    try {
      for (let i = 0; i < 8; i++) await engine.tick();
    } finally {
      await engine.close();
    }
    const subjects = mail.sent.map((m) => `${m.to} ${m.subject.split(" / ")[0]}`).sort();
    assert.deepEqual(
      subjects,
      [
        `${h.staff.confirmedEmail} A follow-up was assigned to you`,
        `${h.staff.confirmedEmail} A follow-up is overdue`,
        `${h.staff.confirmedEmail} Your JomCall follow-ups today`,
        `${h.alice.confirmedEmail} Your JomCall week: 1 call answered, 0 booking requests`,
      ].sort(),
    );
    for (const m of mail.sent)
      for (const secret of [SECRET.name, SECRET.phone, SECRET.text, "QZX", "Studio Contoh"])
        assert.ok(!m.subject.includes(secret) && !m.text.includes(secret), secret);
    const overdue = mail.sent.find((m) => m.subject.startsWith("A follow-up is overdue"))!;
    assert.ok(overdue.text.includes(`item=${itemId}`));
    assert.ok(overdue.text.includes("It was due at 30 Nov 2026, 08:00 and is still open."));
    const states = await h.cleanup.query("select kind,state from app.member_digest where org_id=$1 order by kind", [h.orgA.id]);
    assert.deepEqual(states.rows, [
      { kind: "morning", state: "sent" },
      { kind: "weekly", state: "sent" },
    ]);
  } finally {
    await h.close();
  }
});
