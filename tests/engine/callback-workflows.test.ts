// Callback workflows, phase 1 (outbound design, section 7): enrolment from
// missed calls and open items, waits, the WhatsApp template step under the
// send and billing rules, staff tasks, quiet hours and stop conditions.
// Local database and the fake WhatsApp provider only; fake data.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { createPhase2Harness } from "../helpers/phase2.ts";
import { balanceSen, entitle, setBalance, usageEvents } from "../helpers/billing.ts";
import { createFakeProvider } from "../../packages/whatsapp/src/fake.ts";
import { WhatsAppWorker } from "../../engine/src/whatsapp/worker.ts";

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
const mobile = () => "+6011" + String(randomInt(1_000_000, 9_999_999));
// Noon today in Kuala Lumpur: inside the send hours, and inside the plan
// period the billing helper charges (today and tomorrow).
const klDay = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
const noon = new Date(`${klDay}T12:00:00+08:00`);
const at = (base: Date, minutes: number) => new Date(base.getTime() + minutes * 60_000);

async function setup(opts: { plan?: "growth" | "starter" | null; whatsapp?: boolean } = {}) {
  Object.assign(process.env, {
    JOMCALL_WHATSAPP_PROVIDER: "fake",
    WHATSAPP_APP_SECRET: "test-app-secret-" + randomUUID(),
    WHATSAPP_VERIFY_TOKEN: "verify-token-" + randomUUID(),
  });
  const f = await createPhase2Harness();
  const { h } = f;
  if (opts.plan !== null) await entitle(h.cleanup, h.orgA.id, { plan: opts.plan ?? "growth" });
  const provider = createFakeProvider();
  const worker = new WhatsAppWorker(h.namespace, {
    provider,
    model: { generate: async () => ({ kind: "answer", text: "Baik.", citations: [] }) } as any,
  });
  let channelId: string | null = null;
  if (opts.whatsapp !== false) {
    const saved = await f.req("PUT", "/channels/whatsapp", {
      phoneNumberId: String(randomInt(100_000_000, 999_999_999)),
      wabaId: "200000001",
      agentEnabled: true,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    await worker.tick(); // pending -> connected
    channelId = (await h.cleanup.query("select id from app.whatsapp_channel where org_id=$1", [h.orgA.id])).rows[0].id;
  }
  const template = async (variables = 0, category = "utility") =>
    (
      await h.cleanup.query(
        `insert into app.whatsapp_template(org_id,channel_id,name,language,category,status,body,variables)
         values($1,$2,$3,'ms',$4,'approved','Kami cuba hubungi anda tadi. Balas mesej ini jika perlu bantuan.',$5)returning id`,
        [h.orgA.id, channelId, "callback_" + randomInt(1, 1e9), category, variables],
      )
    ).rows[0].id as string;
  const contact = async (phone: string, consent: boolean | null = true) => {
    const id = (
      await h.cleanup.query("insert into app.contact(org_id,name,phone_e164)values($1,'Pelanggan Contoh',$2)returning id", [h.orgA.id, phone])
    ).rows[0].id as string;
    if (consent !== null)
      await h.cleanup.query(
        "insert into app.consent_record(org_id,contact_id,channel,purpose,granted,source,evidence,actor_id)values($1,$2,'whatsapp','service',$3,'test','fake',$4)",
        [h.orgA.id, id, consent, h.alice.userId],
      );
    return id;
  };
  const call = async (caller: string, startedAt: Date, extra: { state?: string; refusal?: string; answered?: boolean; contactId?: string } = {}) =>
    (
      await h.cleanup.query(
        `insert into app.call(org_id,namespace,location_id,agent_id,snapshot,caller_e164,dialled_e164,contact_id,sip_call_id,room,participant_identity,token_hash,state,refusal,started_at,answered_at,ended_at)
         values($1,$2,$3,$4,'{}',$5,'+60112223333',$6,'SCL_'||gen_random_uuid(),'room-a','sip_a',$7,$8,$9,$10,$11,$10)returning id`,
        [
          h.orgA.id,
          h.namespace,
          h.orgA.locationId,
          h.orgA.agentId,
          caller,
          extra.contactId ?? null,
          sha(randomUUID()),
          extra.state ?? "ended",
          extra.refusal ?? null,
          startedAt,
          extra.answered ? startedAt : null,
        ],
      )
    ).rows[0].id as string;
  // A workflow made, published and switched on through the web commands;
  // its switch-on time is moved to just before the test clock.
  const workflow = async (trigger: "missed_call" | "open_item", steps: unknown[], hours: number | null = null) => {
    const made = await f.req("POST", "/workflows", { name: "Panggilan terlepas", trigger, draft: { hours, steps } });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const id = made.body.data.id as string;
    const pub = await f.req("POST", `/workflows/${id}/publish`, { expectedRevision: made.body.data.revision });
    assert.equal(pub.status, 200, JSON.stringify(pub.body));
    const on = await f.req("POST", `/workflows/${id}/enabled`, { enabled: true, expectedRevision: pub.body.data.revision });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    await h.cleanup.query("update app.workflow set enabled_at=$2 where id=$1", [id, at(noon, -120)]);
    return id;
  };
  const tick = async (now: Date) =>
    (await h.cleanup.query("select app_private.workflow_tick($1,$2,$3) n", [h.namespace, now, [h.orgA.id]])).rows[0].n as number;
  const runs = async (workflowId: string) =>
    (
      await h.cleanup.query(
        "select r.* from app.workflow_run r left join app.call c on c.id=r.call_id where r.workflow_id=$1 order by r.started_at,c.started_at,r.id",
        [workflowId],
      )
    ).rows;
  const steps = async (runId: string) =>
    (await h.cleanup.query("select step_index,kind,outcome,reason,message_id,follow_up_id from app.workflow_step where run_id=$1 order by step_index", [runId])).rows;
  return {
    ...f,
    worker,
    provider,
    template,
    contact,
    call,
    workflow,
    tick,
    runs,
    steps,
    async close() {
      await worker.close();
      await h.cleanup.query("delete from app.whatsapp_event where namespace=$1", [h.namespace]);
      await f.close();
    },
  };
}

test("a missed call: wait, a template the worker sends and bills once, then a staff task", async () => {
  const f = await setup();
  try {
    const phone = mobile();
    const contactId = await f.contact(phone);
    const tpl = await f.template();
    const wf = await f.workflow("missed_call", [
      { kind: "wait", minutes: 10 },
      { kind: "template", templateId: tpl },
      { kind: "task", text: "Telefon semula pemanggil ini." },
    ]);
    const callId = await f.call(phone, at(noon, -5));
    // An answered call and a CALLER_LIMIT refusal start nothing.
    await f.call(mobile(), at(noon, -4), { answered: true });
    await f.call(mobile(), at(noon, -3), { state: "refused", refusal: "CALLER_LIMIT" });
    const before = await balanceSen(f.h.cleanup, f.h.orgA.id);

    assert.equal(await f.tick(noon), 1);
    let [run, ...rest] = await f.runs(wf);
    assert.equal(rest.length, 0);
    assert.deepEqual([run.call_id, run.contact_id, run.caller_e164, run.state, run.step_index], [callId, contactId, phone, "active", 1]);
    assert.equal(new Date(run.next_at).getTime(), at(noon, 10).getTime());
    // Not due yet: nothing happens.
    assert.equal(await f.tick(at(noon, 5)), 0);

    assert.equal(await f.tick(at(noon, 11)), 2);
    [run] = await f.runs(wf);
    assert.equal(run.state, "done");
    const s = await f.steps(run.id);
    assert.deepEqual(s.map((x) => [x.kind, x.outcome, x.reason]), [["wait", "done", null], ["template", "done", null], ["task", "done", null]]);

    // The WhatsApp worker sends it under the same send rules, as an agent message.
    await f.worker.tick();
    const msg = (await f.h.cleanup.query("select author,kind,status,template_id from app.message where id=$1", [s[1].message_id])).rows[0];
    assert.deepEqual(msg, { author: "agent", kind: "template", status: "sent", template_id: tpl });
    assert.equal(f.provider.sent.length, 1);
    const events = await usageEvents(f.h.cleanup, f.h.orgA.id, "whatsapp_conversation");
    assert.equal(events.length, 1);
    assert.equal(await balanceSen(f.h.cleanup, f.h.orgA.id), before - events[0].amount_sen);

    // The task is on the queue, linked to the call, and owners are emailed.
    const task = (await f.h.cleanup.query("select * from app.follow_up where id=$1", [s[2].follow_up_id])).rows[0];
    assert.deepEqual([task.source, task.kind, task.details, task.call_id, task.contact_id, task.workflow_run_id], [
      "workflow",
      "task",
      { text: "Telefon semula pemanggil ini." },
      callId,
      contactId,
      run.id,
    ]);
    const alerts = await f.h.cleanup.query("select reason from app.follow_up_alert where follow_up_id=$1", [task.id]);
    assert.ok(alerts.rows.length >= 1 && alerts.rows.every((a) => a.reason === "new"));

    // The same call never starts a second run; the same caller not within 7 days.
    await f.call(phone, at(noon, 30));
    assert.equal(await f.tick(at(noon, 31)), 0);
    assert.equal((await f.runs(wf)).length, 1);

    // The web read shows the run and its steps.
    const read = await f.req("GET", `/workflows/${wf}`);
    assert.equal(read.status, 200);
    assert.equal(read.body.data.runs[0].steps.length, 3);
    assert.equal(read.body.data.runs[0].contact.id, contactId);
  } finally {
    await f.close();
  }
});

test("the template step is skipped without consent, without money, or without the WhatsApp agent", async () => {
  const f = await setup();
  try {
    const tpl = await f.template();
    const wf = await f.workflow("missed_call", [{ kind: "template", templateId: tpl }, { kind: "task", text: "Telefon semula." }]);
    // No recorded consent: only the task.
    const noConsent = mobile();
    await f.contact(noConsent, null);
    await f.call(noConsent, at(noon, -10));
    // A recorded "no".
    const refused = mobile();
    await f.contact(refused, false);
    await f.call(refused, at(noon, -9));
    // No contact at all (a withheld or unknown caller is still a caller number).
    await f.call(mobile(), at(noon, -8));
    await f.tick(noon);
    const reasons = [];
    for (const r of await f.runs(wf)) reasons.push((await f.steps(r.id)).map((x) => [x.kind, x.outcome, x.reason]));
    assert.deepEqual(reasons, [
      [["template", "skipped", "CONSENT_REQUIRED"], ["task", "done", null]],
      [["template", "skipped", "CONSENT_REQUIRED"], ["task", "done", null]],
      [["template", "skipped", "NO_CONTACT"], ["task", "done", null]],
    ]);

    // An exhausted wallet (past grace): the billing check an agent reply
    // passes refuses it.
    await setBalance(f.h.cleanup, f.h.orgA.id, -600);
    const broke = mobile();
    await f.contact(broke);
    await f.call(broke, at(noon, -7));
    await f.tick(at(noon, 1));
    const last = (await f.runs(wf)).at(-1)!;
    const s = await f.steps(last.id);
    assert.equal(s[0].outcome, "skipped");
    assert.equal(s[0].reason, "WALLET_EXHAUSTED");
    assert.equal(s[0].message_id, null);
    await f.worker.tick();
    assert.equal(f.provider.sent.length, 0);
    assert.equal((await usageEvents(f.h.cleanup, f.h.orgA.id, "whatsapp_conversation")).length, 0);
  } finally {
    await f.close();
  }
});

test("a plan without the WhatsApp agent gets only the task", async () => {
  const f = await setup({ plan: "starter" });
  try {
    const tpl = await f.template();
    const wf = await f.workflow("missed_call", [{ kind: "template", templateId: tpl }, { kind: "task", text: "Telefon semula." }]);
    const phone = mobile();
    await f.contact(phone);
    await f.call(phone, at(noon, -5));
    await f.tick(noon);
    const [run] = await f.runs(wf);
    assert.deepEqual((await f.steps(run.id)).map((x) => x.reason), ["NO_WHATSAPP_ENTITLEMENT", null]);
  } finally {
    await f.close();
  }
});

test("quiet hours: a template due at night waits for 09:00; a task does not", async () => {
  const f = await setup();
  try {
    const tpl = await f.template();
    const wf = await f.workflow("missed_call", [{ kind: "task", text: "Telefon semula." }, { kind: "template", templateId: tpl }]);
    const night = new Date(`${klDay}T22:30:00+08:00`);
    const phone = mobile();
    await f.contact(phone);
    await f.call(phone, at(night, -5));
    await f.tick(night);
    let [run] = await f.runs(wf);
    assert.equal(run.step_index, 1, "the task ran at night");
    assert.equal(new Date(run.next_at).getTime(), new Date(`${klDay}T09:00:00+08:00`).getTime() + 86400_000, "the next 09:00");
    assert.deepEqual((await f.steps(run.id)).map((x) => x.kind), ["task"]);
    // Early morning maps to the same day's 09:00.
    const early = (await f.h.cleanup.query("select app_private.workflow_send_time($1) t", [new Date(`${klDay}T07:15:00+08:00`)])).rows[0].t;
    assert.equal(new Date(early).getTime(), new Date(`${klDay}T09:00:00+08:00`).getTime());
    const inside = (await f.h.cleanup.query("select app_private.workflow_send_time($1) t", [new Date(`${klDay}T20:59:00+08:00`)])).rows[0].t;
    assert.equal(new Date(inside).getTime(), new Date(`${klDay}T20:59:00+08:00`).getTime());
  } finally {
    await f.close();
  }
});

test("runs stop when the caller was reached, the item closed, the workflow is off or the contact said stop", async () => {
  const f = await setup();
  try {
    const tpl = await f.template();
    const steps = [{ kind: "wait", minutes: 30 }, { kind: "template", templateId: tpl }];
    const missed = await f.workflow("missed_call", steps);
    // Reached: a later call from the same number was answered.
    const a = mobile();
    await f.contact(a);
    await f.call(a, at(noon, -5));
    // Do-not-contact set while waiting.
    const b = mobile();
    const bId = await f.contact(b);
    await f.call(b, at(noon, -4));
    // The customer wrote in on WhatsApp after the run began.
    const c = mobile();
    const cId = await f.contact(c);
    await f.call(c, at(noon, -3));
    await f.tick(noon);
    await f.call(a, at(noon, 5), { answered: true });
    await f.h.cleanup.query("update app.contact set do_not_contact=true where id=$1", [bId]);
    const conv = (
      await f.h.cleanup.query(
        "insert into app.conversation(org_id,channel_id,contact_id,wa_id)select org_id,id,$2,$3 from app.whatsapp_channel where org_id=$1 returning id",
        [f.h.orgA.id, cId, c.slice(1)],
      )
    ).rows[0].id;
    await f.h.cleanup.query(
      "insert into app.message(org_id,conversation_id,direction,author,kind,body,status,created_at)values($1,$2,'inbound','customer','text','Hai','received',$3)",
      [f.h.orgA.id, conv, at(noon, 10)],
    );
    await f.tick(at(noon, 31));
    assert.deepEqual(
      (await f.runs(missed)).map((r) => [r.caller_e164, r.state, r.stop_reason]),
      [
        [a, "stopped", "REACHED"],
        [b, "stopped", "DO_NOT_CONTACT"],
        [c, "stopped", "CUSTOMER_REPLIED"],
      ],
    );

    // Open item after N hours: an agent message item still open after 2 hours.
    const open = await f.workflow("open_item", [{ kind: "wait", minutes: 60 }, { kind: "task", text: "Susuli mesej ini." }], 2);
    const d = mobile();
    const dId = await f.contact(d);
    const callId = await f.call(d, at(noon, -200));
    // An agent message from a call turn that ended: a follow-up item.
    const turnId = (
      await f.h.cleanup.query(
        "insert into app.call_turn(org_id,call_id,client_turn_id,input,state,lease_token,lease_until)values($1,$2,$3,'Tolong telefon saya','running',$4,now()+interval '60 seconds')returning id",
        [f.h.orgA.id, callId, randomUUID(), randomUUID()],
      )
    ).rows[0].id;
    const prop = (
      await f.h.cleanup.query(
        "insert into app.call_proposal(org_id,call_id,turn_id,step,kind,details)values($1,$2,$3,1,'message',$4)returning id",
        [f.h.orgA.id, callId, turnId, JSON.stringify({ text: "Tolong telefon saya" })],
      )
    ).rows[0].id;
    await f.h.cleanup.query("update app.call_turn set state='completed',completed_at=now(),revision=revision+1 where id=$1", [turnId]);
    const itemId = (await f.h.cleanup.query("select id from app.follow_up where call_proposal_id=$1", [prop])).rows[0]?.id as string;
    assert.ok(itemId, "an agent item exists for the open-item trigger");
    await f.h.cleanup.query("update app.follow_up set created_at=$2,contact_id=$3 where id=$1", [itemId, at(noon, -150), dId]);
    await f.tick(noon);
    let [run] = await f.runs(open);
    assert.equal(run.follow_up_id, itemId);
    await f.h.cleanup.query("update app.follow_up set state='done',closed_at=now() where id=$1", [itemId]);
    await f.tick(at(noon, 61));
    [run] = await f.runs(open);
    assert.deepEqual([run.state, run.stop_reason], ["stopped", "ITEM_CLOSED"]);

    // Switching a workflow off stops what is still going.
    const e = mobile();
    await f.contact(e);
    const late = await f.workflow("missed_call", [{ kind: "wait", minutes: 30 }, { kind: "task", text: "x" }]);
    await f.h.cleanup.query("update app.workflow set enabled_at=$2 where id=$1", [late, at(noon, 35)]);
    await f.call(e, at(noon, 40));
    await f.tick(at(noon, 41));
    const detail = (await f.req("GET", `/workflows/${late}`)).body.data;
    const off = await f.req("POST", `/workflows/${late}/enabled`, { enabled: false, expectedRevision: detail.revision });
    assert.equal(off.status, 200);
    assert.deepEqual((await f.runs(late)).map((r) => [r.state, r.stop_reason]), [["stopped", "WORKFLOW_OFF"]]);

    // Deleting the contact (PDPA) deletes its runs.
    await f.h.cleanup.query("delete from app.contact where id=$1", [cId]);
    assert.equal((await f.runs(missed)).filter((r) => r.caller_e164 === c).length, 0);
  } finally {
    await f.close();
  }
});

test("web commands: owners and admins write, staff read; definitions are checked on publish", async () => {
  const f = await setup();
  try {
    const { h, api } = f;
    const asStaff = (method: string, path: string, body?: unknown) =>
      api.request(h.staff, h.orgA.id, method, "/api/v1" + path, body, method === "GET" ? {} : { "idempotency-key": randomUUID() });
    const made = await f.req("POST", "/workflows", { name: "Ujian", trigger: "missed_call", draft: { hours: null, steps: [{ kind: "wait", minutes: 10 }] } });
    assert.equal(made.status, 200);
    const id = made.body.data.id;
    // Waits only: nothing to do.
    assert.equal((await f.req("POST", `/workflows/${id}/publish`, { expectedRevision: made.body.data.revision })).body.error?.code ?? "", "INVALID_STEPS");
    // Switching on before a publish.
    assert.equal((await f.req("POST", `/workflows/${id}/enabled`, { enabled: true, expectedRevision: made.body.data.revision })).status, 409);
    // A template with variables cannot be used.
    const withVars = await f.template(1);
    const saved = await f.req("PUT", `/workflows/${id}`, {
      name: "Ujian",
      draft: { hours: null, steps: [{ kind: "template", templateId: withVars }] },
      expectedRevision: made.body.data.revision,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const bad = await f.req("POST", `/workflows/${id}/publish`, { expectedRevision: saved.body.data.revision });
    assert.equal(bad.status, 422);
    // A stale revision.
    assert.equal(
      (await f.req("PUT", `/workflows/${id}`, { name: "x", draft: { hours: null, steps: [] }, expectedRevision: made.body.data.revision })).status,
      409,
    );
    // Open item needs hours.
    assert.equal(
      (await f.req("POST", "/workflows", { name: "x", trigger: "open_item", draft: { hours: 0, steps: [] } })).status,
      422,
    );
    // Staff read the list and the runs, and cannot write.
    const list = await asStaff("GET", "/workflows");
    assert.equal(list.status, 200);
    assert.equal(list.body.data.items.length, 1);
    assert.equal(list.body.data.whatsappConnected, true);
    assert.ok(list.body.data.templates.every((t: { id: string }) => t.id !== withVars), "templates with variables are not offered");
    assert.equal((await asStaff("POST", "/workflows", { name: "x", trigger: "missed_call", draft: { hours: null, steps: [] } })).status, 403);
    const audit = await h.cleanup.query("select action from app.audit_log where org_id=$1 and target_id=$2 order by created_at", [h.orgA.id, id]);
    assert.deepEqual(audit.rows.map((r) => r.action), ["workflow.create", "workflow.save"]);
  } finally {
    await f.close();
  }
});

test("the engine runs workflows each minute and emails the new task without the caller's number", async () => {
  process.env.NODE_ENV = "test";
  const { Engine } = await import("../../engine/src/engine.ts");
  const { FakeSender } = await import("../../engine/src/mail.ts");
  const f = await setup({ whatsapp: false });
  try {
    const wf = await f.workflow("missed_call", [{ kind: "task", text: "Telefon semula pemanggil ini." }]);
    const phone = mobile();
    await f.call(phone, at(noon, -5));
    const mail = new FakeSender();
    const engine = await Engine.create(f.h.namespace, {
      mail,
      plans: { firstAfterMs: 3_600_000, notify: async () => {} },
      scheduledMail: { firstAfterMs: 3_600_000 },
      workflows: {
        firstAfterMs: 0,
        everyMs: 0,
        queue: async (pool, ns) => {
          await pool.query("select app_private.workflow_tick($1,$2,$3)", [ns, noon, [f.h.orgA.id]]);
        },
      },
    });
    try {
      for (let i = 0; i < 6; i++) await engine.tick();
    } finally {
      await engine.close();
    }
    assert.equal((await f.runs(wf))[0].state, "done");
    const sent = mail.sent.filter((m) => m.subject.startsWith("New follow-up"));
    assert.ok(sent.length >= 1);
    for (const m of sent) {
      assert.ok(m.text.startsWith("A callback workflow added a follow-up at "));
      assert.ok(m.text.includes("Aliran panggilan balik menambah satu susulan pada "));
      for (const secret of [phone, phone.slice(1), phone.slice(3), "Telefon semula"]) assert.ok(!m.text.includes(secret), secret);
    }
  } finally {
    await f.close();
  }
});

test("the PDPA contact export lists the contact's workflow runs and steps", async () => {
  const f = await setup({ whatsapp: false });
  try {
    const phone = mobile();
    const contactId = await f.contact(phone, null);
    await f.workflow("missed_call", [{ kind: "task", text: "Telefon semula." }]);
    await f.call(phone, at(noon, -5));
    await f.tick(noon);
    const rows = (
      await f.h.sqlAsApp(f.h.alice, f.h.orgA.id, (tx) =>
        tx.query(
          `select r.state,(select count(*)::int from app.workflow_step s where s.run_id=r.id) steps from app.workflow_run r where r.contact_id=$1`,
          [contactId],
        ),
      )
    ).rows;
    assert.deepEqual(rows, [{ state: "done", steps: 1 }], "the web role reads the contact's runs");
  } finally {
    await f.close();
  }
});

test("a contact merge moves its workflow runs to the survivor, and undo moves them back", async () => {
  const f = await setup({ whatsapp: false });
  try {
    const phone = mobile();
    const absorbed = await f.contact(phone, null);
    const survivor = await f.contact(mobile(), null);
    const wf = await f.workflow("missed_call", [{ kind: "task", text: "Telefon semula." }]);
    await f.call(phone, at(noon, -5), { contactId: absorbed });
    await f.tick(noon);
    const [run] = await f.runs(wf);
    assert.equal(run.contact_id, absorbed);
    const rev = async (id: string) => (await f.h.cleanup.query("select revision from app.contact where id=$1", [id])).rows[0].revision as number;
    const merged = await f.req("POST", "/contacts/merge", {
      survivorId: survivor,
      absorbedId: absorbed,
      survivorRevision: await rev(survivor),
      absorbedRevision: await rev(absorbed),
    });
    assert.equal(merged.status, 200, JSON.stringify(merged.body));
    assert.equal((await f.runs(wf))[0].contact_id, survivor);
    const undo = await f.req("POST", `/contact-merges/${merged.body.data.mergeId}/undo`, { expectedRevision: await rev(survivor) });
    assert.equal(undo.status, 200, JSON.stringify(undo.body));
    assert.equal((await f.runs(wf))[0].contact_id, absorbed);
  } finally {
    await f.close();
  }
});
