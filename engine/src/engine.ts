import pg from "pg";
import { PgBoss } from "pg-boss";
import { z } from "zod";
import {
  databaseConnection,
  operatorEmail,
  validNamespace,
} from "../../packages/contracts/src/hosting.ts";
import { createMailSender, type MailSender } from "./mail.ts";
import { decryptInvitationToken } from "../../packages/domain/src/invitation-crypto.ts";
import { billingNoticeMail, parseBillingNotice } from "./billing-notice.ts";
import { followUpAlertMail, parseFollowUpAlert } from "./follow-up-alert.ts";
import { memberDigestMail, parseMemberDigest } from "./member-digest.ts";
import { failureCode, invitationText } from "./work-text.ts";
import {
  bytesCeilingMail,
  readCeilingMail,
  type BytesCeilingNotice,
  type ReadCeilingNotice,
} from "./read-ceiling.ts";
import {
  openRequestMail,
  readyRequestMail,
  type PhoneRequestNotices,
} from "./phone-request.ts";
const payload = z
  .object({
    outboxId: z.uuid(),
    resourceId: z.uuid(),
    kind: z.enum([
      "privacy.process",
      "invitation.deliver",
      "billing.refusal_notice",
      "follow_up.alert",
      "member.digest",
    ]),
  })
  .strict();
function dsn(name: "WORKER_DATABASE_URL" | "QUEUE_DATABASE_URL") {
  return databaseConnection(process.env[name], name, process.env, "LOCAL_ONLY");
}
// Monthly plan fees (billing design §13). Once an hour the engine lists the
// organizations whose plan needs attention (app_private.plan_orgs_due: no
// period covering now, or an unpaid one) and starts or retries each one's
// current period with app_private.charge_plan_period in its own short
// transaction, so one organization's wallet lock is never held while
// another is charged and each charge reads its own clock. Neither function
// takes a namespace argument because plans are per database, not per queue
// namespace: each environment's engine runs them on its own database. Safe
// to run from several engines at once (one fee per period).
// app_private.charge_due_plans stays in the database for manual use only.
// After the charging pass the run queues the owner emails about the fee
// (app_private.queue_plan_notices: fee due soon, fee unpaid, plan stopped),
// so a fee that could be charged is never announced as unpaid. A failure
// there is logged and never stops the run or the tick.
export type PlanChargeOptions = {
  // Delay before the first run after start, the gap after a run that
  // worked, and the gap after one that failed.
  firstAfterMs?: number;
  everyMs?: number;
  retryMs?: number;
  // Most organizations charged in one tick. The rest are charged by the
  // next ticks, without waiting for the next run, so a list of busy wallets
  // (up to a second each) cannot stall the tick past its health check.
  batch?: number;
  now?: () => number;
  // Lists the organizations due; charges one of them.
  due?: (pool: pg.Pool) => Promise<string[]>;
  charge?: (pool: pg.Pool, orgId: string) => Promise<void>;
  // Queues the plan fee emails once the run's charges are done.
  notify?: (pool: pg.Pool, namespace: string) => Promise<unknown>;
};
async function plansDue(pool: pg.Pool) {
  return (
    await pool.query<{ id: string }>(
      "select id from app_private.plan_orgs_due() as id",
    )
  ).rows.map((r) => r.id);
}
async function chargePlan(pool: pg.Pool, orgId: string) {
  const c = await pool.connect();
  let broken: Error | undefined;
  try {
    await c.query("begin");
    // An organization whose wallet lock is held (a call starting) fails
    // after a second; the run then retries at the short interval.
    await c.query("set local lock_timeout='1s'");
    await c.query("select app_private.charge_plan_period($1,now())", [orgId]);
    await c.query("commit");
  } catch (e) {
    // A connection that cannot roll back is discarded, not reused.
    await c.query("rollback").catch((r) => {
      broken = r instanceof Error ? r : Error("ROLLBACK_FAILED");
    });
    throw e;
  } finally {
    c.release(broken);
  }
}
// Document reading's daily ceiling (owner decision 2026-11-16). Once an
// hour the engine asks app_private.setup_read_ceiling_notice(), which answers
// at most once per Kuala Lumpur day while the ceiling is reached. The code
// SETUP_READ_CEILING is always logged with the counts; the operator gets one
// email when JOMCALL_OPERATOR_EMAIL is set. The database marks the day before
// the email goes out, so a failed send is logged and not retried that day.
// The ceiling on stored upload bytes is checked the same way, on its own
// timer (app_private.setup_bytes_notice(), code SETUP_BYTES_CEILING, from 80
// percent of the ceiling).
export type ReadCeilingOptions = {
  firstAfterMs?: number;
  everyMs?: number;
  // Gap after a check that failed (nothing was marked, so it is safe).
  retryMs?: number;
  now?: () => number;
  notice?: (pool: pg.Pool) => Promise<ReadCeilingNotice | null>;
  bytesNotice?: (pool: pg.Pool) => Promise<BytesCeilingNotice | null>;
  // Defaults to JOMCALL_OPERATOR_EMAIL; null sends nothing.
  operatorEmail?: string | null;
};
async function readCeilingNotice(pool: pg.Pool) {
  return (
    await pool.query<{ value: ReadCeilingNotice | null }>(
      "select app_private.setup_read_ceiling_notice() as value",
    )
  ).rows[0].value;
}
async function bytesCeilingNotice(pool: pg.Pool) {
  return (
    await pool.query<{ value: BytesCeilingNotice | null }>(
      "select app_private.setup_bytes_notice() as value",
    )
  ).rows[0].value;
}
// Phone number requests (2026-11-20). Every five minutes the engine asks
// app_private.phone_request_notices() which requests to write about. Open
// requests are always logged as PHONE_NUMBER_REQUESTED with a count and go
// to the operator when JOMCALL_OPERATOR_EMAIL is set; a ready number goes to
// the organization's owners. The database marks each row before the email
// goes out, and it comes back after four hours. A ready request is confirmed
// after its send and otherwise tried three times, then logged as
// PHONE_REQUEST_READY_UNSENT.
export type PhoneRequestOptions = {
  firstAfterMs?: number;
  everyMs?: number;
  retryMs?: number;
  now?: () => number;
  notices?: (pool: pg.Pool) => Promise<PhoneRequestNotices>;
  sent?: (pool: pg.Pool, id: string) => Promise<void>;
  operatorEmail?: string | null;
};
async function phoneRequestNotices(pool: pg.Pool) {
  return (
    await pool.query<{ value: PhoneRequestNotices }>(
      "select app_private.phone_request_notices() as value",
    )
  ).rows[0].value;
}
async function phoneRequestSent(pool: pg.Pool, id: string) {
  await pool.query("select app_private.phone_request_sent($1)", [id]);
}
// Scheduled follow-up email (follow-up extras design, E6): every five
// minutes the database queues what is due by its own clock in Kuala Lumpur
// time (overdue reminders, the morning summary, the weekly report); a
// second call queues nothing new. Sent through the outbox like the alerts.
export type ScheduledMailOptions = {
  firstAfterMs?: number;
  everyMs?: number;
  now?: () => number;
  queue?: (pool: pg.Pool, namespace: string) => Promise<void>;
};
async function queueScheduledMail(pool: pg.Pool, namespace: string) {
  await pool.query("select app_private.queue_scheduled_mail($1)", [namespace]);
}
// Callback workflows (outbound design, section 7): every minute the
// database starts runs for new missed calls and long-open items, then moves
// due runs on (waits, WhatsApp templates in send hours, staff tasks).
async function runWorkflows(pool: pg.Pool, namespace: string) {
  await pool.query("select app_private.workflow_tick($1)", [namespace]);
}
async function queuePlanNotices(pool: pg.Pool, namespace: string) {
  await pool.query("select app_private.queue_plan_notices($1)", [namespace]);
}
export class Engine {
  private pool: pg.Pool;
  private boss: PgBoss;
  private queue: string;
  private mail: MailSender;
  // Set by each tick that ran to the end; the health check reads it.
  lastTickAt = 0;
  private closed = false;
  private reconciliationCursor: string | null = null;
  private plans: Required<PlanChargeOptions>;
  private plansDueAt: number;
  // The organizations the current run has still to charge, and its counts.
  private planQueue: string[] = [];
  private planCounts = { ok: 0, failed: 0 };
  private ceiling: Required<ReadCeilingOptions>;
  private ceilingDueAt: number;
  private bytesDueAt: number;
  private requests: Required<PhoneRequestOptions>;
  private requestsDueAt: number;
  private scheduled: Required<ScheduledMailOptions>;
  private scheduledDueAt: number;
  private workflows: Required<ScheduledMailOptions>;
  private workflowsDueAt: number;
  private constructor(
    readonly namespace: string,
    plans: PlanChargeOptions = {},
    ceiling: ReadCeilingOptions = {},
    mail?: MailSender,
    requests: PhoneRequestOptions = {},
    scheduled: ScheduledMailOptions = {},
    workflows: ScheduledMailOptions = {},
  ) {
    validNamespace(namespace);
    this.plans = {
      firstAfterMs: 60_000,
      everyMs: 3_600_000,
      retryMs: 300_000,
      batch: 25,
      now: Date.now,
      due: plansDue,
      charge: chargePlan,
      notify: queuePlanNotices,
      ...plans,
    };
    this.plansDueAt = this.plans.now() + this.plans.firstAfterMs;
    this.ceiling = {
      firstAfterMs: 60_000,
      everyMs: 3_600_000,
      retryMs: 300_000,
      now: Date.now,
      notice: readCeilingNotice,
      bytesNotice: bytesCeilingNotice,
      // An invalid address stops the engine at start, naming the setting.
      operatorEmail: operatorEmail(),
      ...ceiling,
    };
    this.ceilingDueAt = this.ceiling.now() + this.ceiling.firstAfterMs;
    this.bytesDueAt = this.ceilingDueAt;
    this.requests = {
      firstAfterMs: 60_000,
      everyMs: 300_000,
      retryMs: 300_000,
      now: Date.now,
      notices: phoneRequestNotices,
      sent: phoneRequestSent,
      operatorEmail: this.ceiling.operatorEmail,
      ...requests,
    };
    this.requestsDueAt = this.requests.now() + this.requests.firstAfterMs;
    this.scheduled = {
      firstAfterMs: 60_000,
      everyMs: 300_000,
      now: Date.now,
      queue: queueScheduledMail,
      ...scheduled,
    };
    this.scheduledDueAt = this.scheduled.now() + this.scheduled.firstAfterMs;
    this.workflows = {
      firstAfterMs: 30_000,
      everyMs: 60_000,
      now: Date.now,
      queue: runWorkflows,
      ...workflows,
    };
    this.workflowsDueAt = this.workflows.now() + this.workflows.firstAfterMs;
    // Local mode: Mailpit on loopback. Hosted mode: SMTP with TLS, or
    // Cloudflare Email Service when JOMCALL_MAIL_PROVIDER=cloudflare.
    this.mail = mail ?? createMailSender();
    this.pool = new pg.Pool({
      ...dsn("WORKER_DATABASE_URL"),
      max: 3,
    });
    this.pool.on("error", () => console.error("WORKER_DATABASE_POOL_ERROR"));
    this.boss = new PgBoss({
      ...dsn("QUEUE_DATABASE_URL"),
      schema: "pgboss",
      createSchema: false,
    });
    this.boss.on("error", () => console.error("QUEUE_ERROR"));
    this.queue = "core_" + namespace;
  }
  static async create(
    namespace = "local",
    options: {
      plans?: PlanChargeOptions;
      readCeiling?: ReadCeilingOptions;
      mail?: MailSender;
      phoneRequests?: PhoneRequestOptions;
      scheduledMail?: ScheduledMailOptions;
      workflows?: ScheduledMailOptions;
    } = {},
  ) {
    const e = new Engine(
      namespace,
      options.plans,
      options.readCeiling,
      options.mail,
      options.phoneRequests,
      options.scheduledMail,
      options.workflows,
    );
    try {
      await e.boss.start();
      await e.boss.createQueue(e.queue, {
        retryLimit: 4,
        retryDelay: 1,
        retryBackoff: true,
        retryDelayMax: 60,
        expireInSeconds: 30,
      });
      return e;
    } catch (err) {
      await e.close();
      throw err;
    }
  }
  private async reconcileTerminalWork() {
    const pending = await this.pool.query(
      "select * from app_private.unsettled_outbox($1,$2,20)",
      [this.namespace, this.reconciliationCursor],
    );
    for (const operation of pending.rows) {
      const [job] = await this.boss.findJobs(this.queue, {
        id: operation.operation_id,
      });
      // A job missing from the queue: a billing notice is put back for
      // claim_outbox under the same operation id (sent again, at most a few
      // times, never a refusal from an earlier day); every other kind fails
      // as before and is recoverable via an explicit domain retry.
      if (!job) {
        await this.pool.query(
          "select app_private.requeue_lost_outbox($1,$2)",
          [operation.id, this.namespace],
        );
      } else if (job.state === "failed" || job.state === "cancelled") {
        await this.pool.query(
          "select app_private.fail_terminal_outbox($1,$2)",
          [operation.id, this.namespace],
        );
      }
    }
    this.reconciliationCursor =
      pending.rows.length === 20 ? pending.rows.at(-1)!.id : null;
  }
  // At most once per interval; a run whose list is longer than one batch
  // carries on at the next ticks. A failure is logged with counts only and
  // retried sooner, and never stops the tick.
  private async chargeDuePlans() {
    const now = this.plans.now();
    if (!this.planQueue.length) {
      if (now < this.plansDueAt) return;
      try {
        this.planQueue = await this.plans.due(this.pool);
      } catch {
        return this.endPlanRun(now, true);
      }
    }
    for (const orgId of this.planQueue.splice(0, this.plans.batch)) {
      try {
        await this.plans.charge(this.pool, orgId);
        this.planCounts.ok++;
      } catch {
        this.planCounts.failed++;
      }
    }
    if (!this.planQueue.length) {
      // Charges first, then the emails, in their own statement. Queued
      // even when some charges failed, so one stuck organization does not
      // silence the others; skipped when the list itself failed (the retry
      // run queues them).
      try {
        await this.plans.notify(this.pool, this.namespace);
      } catch {
        console.error("PLAN_NOTICE_RUN_FAILED");
      }
      this.endPlanRun(now, false);
    }
  }
  private endPlanRun(now: number, listFailed: boolean) {
    const { ok, failed } = this.planCounts;
    this.planCounts = { ok: 0, failed: 0 };
    if (listFailed || failed > 0) {
      this.plansDueAt = now + this.plans.retryMs;
      console.error("PLAN_CHARGE_RUN_FAILED", `ok=${ok} failed=${failed}`);
    } else this.plansDueAt = now + this.plans.everyMs;
  }
  // Never throws: a failed check is retried sooner, a failed send is logged.
  private async noticeReadCeiling() {
    const now = this.ceiling.now();
    if (now < this.ceilingDueAt) return;
    let n: ReadCeilingNotice | null;
    try {
      n = await this.ceiling.notice(this.pool);
    } catch {
      this.ceilingDueAt = now + this.ceiling.retryMs;
      console.error("SETUP_READ_CEILING_CHECK_FAILED");
      return;
    }
    this.ceilingDueAt = now + this.ceiling.everyMs;
    if (!n) return;
    console.error(
      "SETUP_READ_CEILING",
      `started=${n.started} ceiling=${n.ceiling} waiting=${n.waiting}`,
    );
    if (!this.ceiling.operatorEmail) return;
    try {
      await this.mail.send({
        to: this.ceiling.operatorEmail,
        ...readCeilingMail(n),
        operationId: `setup-read-ceiling-${n.day}`,
      });
    } catch {
      console.error("SETUP_READ_CEILING_MAIL_FAILED");
    }
  }
  // The stored-uploads ceiling, with the same cadence and error handling.
  private async noticeBytesCeiling() {
    const now = this.ceiling.now();
    if (now < this.bytesDueAt) return;
    let n: BytesCeilingNotice | null;
    try {
      n = await this.ceiling.bytesNotice(this.pool);
    } catch {
      this.bytesDueAt = now + this.ceiling.retryMs;
      console.error("SETUP_BYTES_CEILING_CHECK_FAILED");
      return;
    }
    this.bytesDueAt = now + this.ceiling.everyMs;
    if (!n) return;
    console.error(
      "SETUP_BYTES_CEILING",
      `stored=${n.storedBytes} max=${n.maxBytes}`,
    );
    if (!this.ceiling.operatorEmail) return;
    try {
      await this.mail.send({
        to: this.ceiling.operatorEmail,
        ...bytesCeilingMail(n),
        operationId: `setup-bytes-ceiling-${n.day}`,
      });
    } catch {
      console.error("SETUP_BYTES_CEILING_MAIL_FAILED");
    }
  }
  // Phone number requests. Never throws.
  private async noticePhoneRequests() {
    const now = this.requests.now();
    if (now < this.requestsDueAt) return;
    let n: PhoneRequestNotices;
    try {
      n = await this.requests.notices(this.pool);
    } catch {
      this.requestsDueAt = now + this.requests.retryMs;
      console.error("PHONE_REQUEST_CHECK_FAILED");
      return;
    }
    this.requestsDueAt = now + this.requests.everyMs;
    if (n.open.length)
      console.error("PHONE_NUMBER_REQUESTED", `open=${n.open.length}`);
    for (const r of n.open) {
      if (!this.requests.operatorEmail) break;
      try {
        await this.mail.send({
          to: this.requests.operatorEmail,
          ...openRequestMail(r),
          operationId: `phone-request-${r.id}-${Math.floor(now / 3_600_000)}`,
        });
      } catch {
        console.error("PHONE_REQUEST_MAIL_FAILED", "kind=operator");
      }
    }
    for (const r of n.ready) {
      let sent = 0;
      if (r.e164)
        for (const [i, to] of r.emails.entries()) {
          try {
            await this.mail.send({
              to,
              ...readyRequestMail(r, this.mail.inviteBase),
              operationId: `phone-ready-${r.id}:${i}`,
            });
            sent++;
          } catch {
            console.error("PHONE_REQUEST_MAIL_FAILED", "kind=owner");
          }
        }
      // Confirmed only when every owner was written to; otherwise the
      // database returns it again, three times in all.
      if (r.e164 && r.emails.length > 0 && sent === r.emails.length) {
        try {
          await this.requests.sent(this.pool, r.id);
        } catch {
          console.error("PHONE_REQUEST_CONFIRM_FAILED");
        }
      } else if (r.lastTry) console.error("PHONE_REQUEST_READY_UNSENT", `id=${r.id}`);
    }
  }
  // Never throws: a failure is logged and tried again at the next interval.
  private async queueScheduled() {
    const now = this.scheduled.now();
    if (now < this.scheduledDueAt) return;
    this.scheduledDueAt = now + this.scheduled.everyMs;
    try {
      await this.scheduled.queue(this.pool, this.namespace);
    } catch {
      console.error("SCHEDULED_MAIL_RUN_FAILED");
    }
  }
  // Never throws, like the scheduled mail.
  private async runWorkflows() {
    const now = this.workflows.now();
    if (now < this.workflowsDueAt) return;
    this.workflowsDueAt = now + this.workflows.everyMs;
    try {
      await this.workflows.queue(this.pool, this.namespace);
    } catch {
      console.error("WORKFLOW_RUN_FAILED");
    }
  }
  async tick(failAt?: "after-enqueue" | "before-commit") {
    if (failAt && process.env.NODE_ENV !== "test") throw Error("TEST_ONLY");
    await this.chargeDuePlans();
    await this.noticeReadCeiling();
    await this.noticeBytesCeiling();
    await this.noticePhoneRequests();
    await this.queueScheduled();
    await this.runWorkflows();
    await this.pool.query("select app_private.maintain_jobs($1)", [
      this.namespace,
    ]);
    await this.reconcileTerminalWork();
    const outbox = await this.pool.query(
      "select * from app_private.claim_outbox($1,20)",
      [this.namespace],
    );
    for (const o of outbox.rows) {
      await this.boss.send(
        this.queue,
        { outboxId: o.id, resourceId: o.resource_id, kind: o.kind },
        { id: o.operation_id },
      );
      if (failAt === "after-enqueue") throw Error("INJECTED_CRASH");
      await this.pool.query("select app_private.ack_outbox($1,$2)", [
        o.id,
        this.namespace,
      ]);
    }
    const jobs = await this.boss.fetch(this.queue, {
      batchSize: 2,
      includeMetadata: true,
    });
    await Promise.all(
      jobs.map(async (job) => {
        let parsed: z.infer<typeof payload> | undefined;
        try {
          parsed = payload.parse(job.data);
          if (parsed.kind === "privacy.process") {
            const tx = await this.pool.connect();
            try {
              await tx.query("begin");
              await tx.query("select app_private.process_privacy($1,$2)", [
                parsed.resourceId,
                this.namespace,
              ]);
              if (failAt === "before-commit") throw Error("INJECTED_CRASH");
              await tx.query("commit");
            } catch (e) {
              await tx.query("rollback");
              throw e;
            } finally {
              tx.release();
            }
          } else if (parsed.kind === "billing.refusal_notice") {
            // Owner email for a plan or wallet refusal (billing design §13).
            const p = (
              await this.pool.query(
                "select app_private.billing_notice_payload($1,$2) as value",
                [parsed.outboxId, this.namespace],
              )
            ).rows[0].value;
            if (p) {
              const mail = billingNoticeMail(parseBillingNotice(p), this.mail.inviteBase);
              for (const [i, to] of (p.emails as string[]).entries())
                await this.mail.send({
                  to,
                  subject: mail.subject,
                  text: mail.text,
                  operationId: `${p.operationId}:${i}`,
                });
              await this.pool.query(
                "select app_private.ack_billing_notice($1,$2,false)",
                [parsed.outboxId, this.namespace],
              );
            }
          } else if (parsed.kind === "follow_up.alert") {
            // Email for a new or assigned follow-up; no customer data.
            const p = (
              await this.pool.query(
                "select app_private.follow_up_alert_payload($1,$2) as value",
                [parsed.outboxId, this.namespace],
              )
            ).rows[0].value;
            if (p) {
              const a = parseFollowUpAlert(p);
              const mail = followUpAlertMail(a, this.mail.inviteBase);
              await this.mail.send({
                to: a.email,
                subject: mail.subject,
                text: mail.text,
                operationId: a.operationId,
              });
              await this.pool.query(
                "select app_private.ack_follow_up_alert($1,$2,false)",
                [parsed.outboxId, this.namespace],
              );
            }
          } else if (parsed.kind === "member.digest") {
            // Morning summary or weekly report; figures only.
            const p = (
              await this.pool.query(
                "select app_private.member_digest_payload($1,$2) as value",
                [parsed.outboxId, this.namespace],
              )
            ).rows[0].value;
            if (p) {
              const d = parseMemberDigest(p);
              const mail = memberDigestMail(d, this.mail.inviteBase);
              await this.mail.send({
                to: d.email,
                subject: mail.subject,
                text: mail.text,
                operationId: d.operationId,
              });
              await this.pool.query(
                "select app_private.ack_member_digest($1,$2,false)",
                [parsed.outboxId, this.namespace],
              );
            }
          } else {
            const p = (
              await this.pool.query(
                "select app_private.invitation_payload($1,$2) as value",
                [parsed.outboxId, this.namespace],
              )
            ).rows[0].value;
            if (p) {
              const token = decryptInvitationToken(
                p.ciphertext,
                process.env.INVITATION_KEY!,
                p.orgId + p.id,
              );
              await this.mail.send({
                to: p.email,
                subject: this.mail.subject,
                text: invitationText(
                  `${this.mail.inviteBase}/invite?token=${token}`,
                ),
                operationId: p.operationId,
              });
              await this.pool.query(
                "select app_private.ack_invitation($1,$2,false)",
                [parsed.outboxId, this.namespace],
              );
            }
          }
          await this.boss.complete(this.queue, job.id);
        } catch (e) {
          if (e instanceof Error && e.message === "INJECTED_CRASH") {
            await this.boss.fail(this.queue, job.id, { code: "INTERRUPTED" });
            await this.boss.retry(this.queue, job.id);
            throw e;
          }
          if (parsed?.kind === "privacy.process")
            await this.pool.query("select app_private.fail_work($1,$2)", [
              parsed.resourceId,
              this.namespace,
            ]);
          if (parsed?.kind === "billing.refusal_notice" && job.retryCount >= 4)
            await this.pool.query(
              "select app_private.ack_billing_notice($1,$2,true)",
              [parsed.outboxId, this.namespace],
            );
          if (parsed?.kind === "follow_up.alert" && job.retryCount >= 4)
            await this.pool.query(
              "select app_private.ack_follow_up_alert($1,$2,true)",
              [parsed.outboxId, this.namespace],
            );
          if (parsed?.kind === "member.digest" && job.retryCount >= 4)
            await this.pool.query(
              "select app_private.ack_member_digest($1,$2,true)",
              [parsed.outboxId, this.namespace],
            );
          if (parsed?.kind === "invitation.deliver" && job.retryCount >= 4)
            await this.pool.query(
              "select app_private.ack_invitation($1,$2,true)",
              [parsed.outboxId, this.namespace],
            );
          await this.boss.fail(this.queue, job.id, {
            code: "PROCESSING_FAILED",
          });
          // The kind and a code only: an error message can carry an address.
          console.error(
            "WORK_FAILED",
            job.id,
            `kind=${parsed?.kind ?? "unknown"}`,
            `reason=${failureCode(e)}`,
          );
        }
      }),
    );
    this.lastTickAt = Date.now();
    return outbox.rowCount! + jobs.length;
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.mail.close?.();
    await this.boss.stop({ graceful: true, timeout: 5000 });
    await this.pool.end();
  }
}
