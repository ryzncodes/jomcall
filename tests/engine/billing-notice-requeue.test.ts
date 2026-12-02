import { test } from "node:test";
import assert from "node:assert/strict";
import { PgBoss } from "pg-boss";
import { createHarness } from "../helpers/local.ts";
import { Engine } from "../../engine/src/engine.ts";
import { FakeSender } from "../../engine/src/mail.ts";

// A billing notice whose queue job was lost is sent again by reconciliation
// (app_private.unsettled_outbox, requeue_lost_outbox; migration
// 20261202160000_billing_notice_requeue.sql), once, and never a refusal from
// an earlier Kuala Lumpur day.
process.env.NODE_ENV = "test";
type H = Awaited<ReturnType<typeof createHarness>>;
const stub = { plans: { firstAfterMs: 3_600_000, notify: async () => {} } };
const klToday = "(now() at time zone 'Asia/Kuala_Lumpur')::date";

// A refusal notice and its outbox row, already handed to the queue
// (delivered_at set) but with no queue job: the lost-job state.
async function lostNotice(h: H, day = klToday, attempts = 1) {
  const notice = (
    await h.cleanup.query(
      `insert into app.billing_notice(org_id,namespace,channel,reason,kl_day)values($1,$2,'phone','WALLET_EXHAUSTED',${day})returning id`,
      [h.orgA.id, h.namespace],
    )
  ).rows[0].id as string;
  const outbox = (
    await h.cleanup.query(
      "insert into app.outbox(org_id,namespace,kind,resource_id,delivered_at,attempts)values($1,$2,'billing.refusal_notice',$3,now(),$4)returning id,operation_id",
      [h.orgA.id, h.namespace, notice, attempts],
    )
  ).rows[0];
  return { notice, outbox: outbox.id as string, operation: outbox.operation_id as string };
}
const state = async (h: H, notice: string) =>
  (await h.cleanup.query("select delivery_state from app.billing_notice where id=$1", [notice])).rows[0].delivery_state as string;

async function withEngine(h: H, mail: FakeSender, run: (e: Engine) => Promise<void>) {
  const engine = await Engine.create(h.namespace, { mail, ...stub });
  try {
    await run(engine);
  } finally {
    await engine.close();
  }
}

test("a lost refusal notice is sent once more, under the same operation id, and not again", async () => {
  const h = await createHarness();
  const mail = new FakeSender();
  try {
    const n = await lostNotice(h);
    await withEngine(h, mail, async (e) => {
      for (let i = 0; i < 4; i++) await e.tick();
    });
    assert.equal(mail.sent.length, 1);
    assert.equal(mail.sent[0].to, h.alice.confirmedEmail);
    assert.equal(mail.sent[0].operationId, `${n.operation}:0`);
    assert.match(mail.sent[0].text, /wallet balance has run out/);
    assert.equal(await state(h, n.notice), "sent");
    await withEngine(h, mail, async (e) => {
      for (let i = 0; i < 3; i++) await e.tick();
    });
    assert.equal(mail.sent.length, 1, "a sent notice is never requeued");
  } finally {
    await h.close();
  }
});

test("a lost refusal from an earlier day is skipped, and a row claimed five times fails, without email", async () => {
  const h = await createHarness();
  const mail = new FakeSender();
  try {
    const old = await lostNotice(h, `${klToday}-1`);
    await h.cleanup.query("update app.billing_notice set reason='WALLET_UNFUNDED' where id=$1", [old.notice]);
    const tired = await lostNotice(h, klToday, 5);
    await withEngine(h, mail, async (e) => {
      for (let i = 0; i < 3; i++) await e.tick();
    });
    assert.deepEqual(mail.sent, []);
    assert.equal(await state(h, old.notice), "skipped");
    assert.equal(await state(h, tired.notice), "failed");
  } finally {
    await h.close();
  }
});

test("a notice whose job is still queued is sent once; a cancelled job fails the notice", async () => {
  const h = await createHarness();
  const mail = new FakeSender();
  try {
    const queued = await lostNotice(h);
    await withEngine(h, mail, async (e) => {
      const boss = (e as unknown as { boss: PgBoss }).boss,
        name = "core_" + h.namespace;
      await boss.send(name, { outboxId: queued.outbox, resourceId: queued.notice, kind: "billing.refusal_notice" }, { id: queued.operation });
      for (let i = 0; i < 4; i++) await e.tick();
      assert.equal(mail.sent.length, 1, "the queued job sends; reconciliation does not add a second");
      assert.equal(await state(h, queued.notice), "sent");
      // A job the queue cancelled: the notice is marked failed, nothing sent.
      await h.cleanup.query("delete from app.billing_notice where id=$1", [queued.notice]);
      const cancelled = await lostNotice(h);
      await boss.send(name, { outboxId: cancelled.outbox, resourceId: cancelled.notice, kind: "billing.refusal_notice" }, { id: cancelled.operation, startAfter: 3600 });
      await boss.cancel(name, cancelled.operation);
      for (let i = 0; i < 2; i++) await e.tick();
      assert.equal(await state(h, cancelled.notice), "failed");
    });
    assert.equal(mail.sent.length, 1);
  } finally {
    await h.close();
  }
});

test("an engine from before this change (fail_terminal_outbox only) marks a lost notice failed and sends nothing", async () => {
  const h = await createHarness();
  try {
    const n = await lostNotice(h);
    const rows = (
      await h.cleanup.query("select id from app_private.unsettled_outbox($1,null,20)", [h.namespace])
    ).rows.map((r) => r.id);
    assert.deepEqual(rows, [n.outbox]);
    await h.cleanup.query("select app_private.fail_terminal_outbox($1,$2)", [n.outbox, h.namespace]);
    assert.equal(await state(h, n.notice), "failed");
    assert.deepEqual(
      (await h.cleanup.query("select id from app_private.unsettled_outbox($1,null,20)", [h.namespace])).rows,
      [],
    );
  } finally {
    await h.close();
  }
});
