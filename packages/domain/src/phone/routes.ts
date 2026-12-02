import type { PoolClient } from "pg";
import { AppError, uuid, type TenantContext } from "../../../contracts/src/index.ts";
import {
  phoneNumberCreate,
  phoneNumberUpdate,
  phoneNumberRequestCreate,
  callList,
  callSummaryUpdate,
  type CallAiSummary,
  type PhoneNumber,
  type PhoneNumberRequest,
} from "../../../contracts/src/phone.ts";
import { isHosted } from "../../../contracts/src/hosting.ts";
import { manager } from "../authorization.ts";
import { command, audit } from "../../../db/src/receipts.ts";
import { followUpsOf } from "../follow-up/routes.ts";
import { telephonyReadiness } from "./telephony.ts";
import { whatsappMode } from "../../../whatsapp/src/provider.ts";

const SUMMARY =
  "id,caller_e164,dialled_e164,state,refusal,outcome,language,after_hours,do_not_contact,transfer_result,started_at,duration_seconds";
// The list row also carries the AI summary's reason once it is written.
const LIST_SUMMARY =
  SUMMARY.split(",").map((c) => "c." + c).join(",") +
  ",case when s.state='done' then s.reason_en end as reason_en,case when s.state='done' then s.reason_ms end as reason_ms";
const AI_SUMMARY =
  "state,reason_en,reason_ms,outcome_en,outcome_ms,next_step_en,next_step_ms,edited,created_at,completed_at,revision";

async function aiSummary(tx: PoolClient, ctx: TenantContext, callId: string): Promise<CallAiSummary | null> {
  return (
    (
      await tx.query(
        `select ${AI_SUMMARY} from app.call_summary where org_id=$1 and call_id=$2`,
        [ctx.orgId, callId],
      )
    ).rows[0] ?? null
  );
}

// A dialled number may be active in one organization only. Other
// organizations' rows are invisible here, so the unique index decides.
async function guarded<T>(tx: PoolClient, run: () => Promise<T>): Promise<T> {
  await tx.query("savepoint phone_number");
  try {
    const out = await run();
    await tx.query("release savepoint phone_number");
    return out;
  } catch (error: any) {
    await tx.query("rollback to savepoint phone_number");
    if (error?.code === "23505") throw new AppError("NUMBER_IN_USE", 409);
    if (error?.code === "23503") throw new AppError("NOT_FOUND", 404);
    throw error;
  }
}

async function checkTargets(tx: PoolClient, ctx: TenantContext, locationId: string, agentId: string) {
  const ok = (
    await tx.query(
      "select 1 from app.location l join app.agent a on a.org_id=l.org_id where l.org_id=$1 and l.id=$2 and l.archived_at is null and a.id=$3",
      [ctx.orgId, locationId, agentId],
    )
  ).rowCount;
  if (!ok) throw new AppError("NOT_FOUND", 404);
}

async function loadNumber(tx: PoolClient, ctx: TenantContext, id: string): Promise<PhoneNumber> {
  const row = (
    await tx.query("select * from app.phone_number where org_id=$1 and id=$2", [ctx.orgId, id])
  ).rows[0];
  if (!row) throw new AppError("NOT_FOUND", 404);
  return row;
}

function cursorOf(row: { started_at: Date | string; id: string }) {
  return Buffer.from(new Date(row.started_at).toISOString() + "|" + row.id).toString("base64url");
}
function parseCursor(raw: string | undefined) {
  if (!raw) return null;
  const [at, id] = Buffer.from(raw, "base64url").toString().split("|");
  if (!at || Number.isNaN(Date.parse(at)) || !uuid.safeParse(id).success)
    throw new AppError("VALIDATION_FAILED", 422);
  return { at, id };
}

const REQUEST = "id,area,forward_from,state,created_at,ready_at";
async function latestRequest(tx: PoolClient, ctx: TenantContext): Promise<PhoneNumberRequest | null> {
  return (
    (
      await tx.query(
        `select ${REQUEST} from app.phone_number_request where org_id=$1 order by created_at desc,id limit 1`,
        [ctx.orgId],
      )
    ).rows[0] ?? null
  );
}
// Whether the plan in force includes a phone number. Staff read this screen
// too, so it is its own read and not the managers' plan summary.
async function planIncludesNumber(tx: PoolClient, ctx: TenantContext) {
  return (
    await tx.query("select app_private.plan_has_phone_number($1) as value", [ctx.orgId])
  ).rows[0].value === true;
}

// Hosted mode: switching a number back on must stay within the numbers the
// plan includes, as the operator's assign command checks
// (scripts/hosted/phone-assign-core.ts, same lock). A number already on is
// left alone. Local mode keeps plan-less numbers for development and tests.
async function requireNumberRoom(tx: PoolClient, ctx: TenantContext, id: string) {
  await tx.query("select pg_advisory_xact_lock(hashtextextended('phone-assign:'||$1::text,0))", [ctx.orgId]);
  const row = (await tx.query("select active from app.phone_number where org_id=$1 and id=$2", [ctx.orgId, id])).rows[0];
  if (!row || row.active) return;
  const included = Number(
    (await tx.query("select app_private.plan_phone_numbers($1) as value", [ctx.orgId])).rows[0].value,
  );
  if (included <= 0) throw new AppError("PLAN_REQUIRED", 409);
  const active = Number(
    (await tx.query("select count(*)::int as n from app.phone_number where org_id=$1 and active", [ctx.orgId])).rows[0].n,
  );
  if (active >= included) throw new AppError("NUMBER_LIMIT", 409);
}

export async function phoneRoute(
  tx: PoolClient,
  ctx: TenantContext,
  method: string,
  path: string,
  body: unknown,
  key: string,
  query: URLSearchParams,
) {
  // Which channel pages the sidebar shows. Three booleans, readable by every
  // member role. A provider switch with an invalid value counts as off.
  if (path === "/channels" && method === "GET") {
    let whatsapp = false;
    try {
      whatsapp = whatsappMode() !== "disabled";
    } catch {
      // An invalid value deliberately counts as not connected.
    }
    // The page shows whenever a phone line can exist. Without a plan that
    // includes a number it says so and links to Billing.
    const phone = telephonyReadiness().configured;
    // What this workspace actually answers on: a provider and an active
    // number, or WhatsApp switched on and a connected number with the agent.
    const live = {
      phone:
        phone &&
        (
          await tx.query(
            "select 1 from app.phone_number where org_id=$1 and active limit 1",
            [ctx.orgId],
          )
        ).rowCount! > 0,
      whatsapp:
        whatsapp &&
        (
          await tx.query(
            "select 1 from app.whatsapp_channel where org_id=$1 and state='connected' and agent_enabled limit 1",
            [ctx.orgId],
          )
        ).rowCount! > 0,
    };
    return { phone, whatsapp, integrations: false, live };
  }
  // Ask for a phone number. An operator buys it and adds it; the engine
  // emails the operator. Refused without a plan that includes a number,
  // when the workspace already has a number, and while a request is open.
  if (path === "/phone-number-requests" && method === "POST") {
    manager(ctx);
    const v = phoneNumberRequestCreate.parse(body);
    return command(
      tx, ctx, key, "requestPhoneNumber", v,
      async () => {
        if (!(await planIncludesNumber(tx, ctx))) throw new AppError("PLAN_REQUIRED", 409);
        const has = (
          await tx.query("select 1 from app.phone_number where org_id=$1 and active limit 1", [ctx.orgId])
        ).rowCount;
        if (has) throw new AppError("NUMBER_EXISTS", 409);
        await tx.query("savepoint phone_request");
        let row;
        try {
          row = (
            await tx.query(
              `insert into app.phone_number_request(org_id,area,forward_from,requested_by)values($1,$2,$3,$4)returning ${REQUEST}`,
              [ctx.orgId, v.area, v.forwardFrom, ctx.identity.userId],
            )
          ).rows[0];
          await tx.query("release savepoint phone_request");
        } catch (error: any) {
          await tx.query("rollback to savepoint phone_request");
          if (error?.code === "23505") throw new AppError("REQUEST_OPEN", 409);
          throw error;
        }
        await audit(tx, ctx, "phone_number.requested", "phone_number_request", row.id);
        return { ref: { id: row.id }, data: row };
      },
      async (ref) =>
        (
          await tx.query(
            `select ${REQUEST} from app.phone_number_request where org_id=$1 and id=$2`,
            [ctx.orgId, ref.id],
          )
        ).rows[0],
    );
  }
  const numbers = path.match(/^\/phone-numbers(?:\/([^/]+))?$/);
  if (numbers) {
    const id = numbers[1] ? uuid.parse(numbers[1]) : null;
    if (method === "GET" && !id)
      return {
        items: (
          await tx.query(
            "select * from app.phone_number where org_id=$1 order by active desc,created_at,id limit 100",
            [ctx.orgId],
          )
        ).rows,
        provider: telephonyReadiness(),
        request: await latestRequest(tx, ctx),
        planIncludesNumber: await planIncludesNumber(tx, ctx),
      };
    if (method === "POST" && !id) {
      manager(ctx);
      // Hosted numbers all sit on one shared trunk, and a call is routed by
      // the dialled number alone: a workspace that could add any number
      // could answer another business's callers. There the operator adds the
      // row (RUNBOOK step 11); customers ask through /phone-number-requests.
      if (isHosted()) throw new AppError("FORBIDDEN", 403);
      const v = phoneNumberCreate.parse(body);
      return command(
        tx, ctx, key, "createPhoneNumber", v,
        async () => {
          await checkTargets(tx, ctx, v.locationId, v.agentId);
          const row = await guarded(tx, async () =>
            (
              await tx.query(
                "insert into app.phone_number(org_id,e164,label,location_id,agent_id,transfer_e164)values($1,$2,$3,$4,$5,$6)returning *",
                [ctx.orgId, v.e164, v.label, v.locationId, v.agentId, v.transferE164],
              )
            ).rows[0],
          );
          await audit(tx, ctx, "phone_number.created", "phone_number", row.id);
          return { ref: { id: row.id }, data: row };
        },
        (ref) => loadNumber(tx, ctx, ref.id as string),
      );
    }
    if (method === "PATCH" && id) {
      manager(ctx);
      const v = phoneNumberUpdate.parse(body);
      return command(
        tx, ctx, key, "updatePhoneNumber", { id, ...v },
        async () => {
          await checkTargets(tx, ctx, v.locationId, v.agentId);
          if (v.active && isHosted()) await requireNumberRoom(tx, ctx, id);
          const row = await guarded(tx, async () =>
            (
              await tx.query(
                "update app.phone_number set label=$3,location_id=$4,agent_id=$5,transfer_e164=$6,active=$7,revision=revision+1,updated_at=now() where org_id=$1 and id=$2 and revision=$8 returning *",
                [ctx.orgId, id, v.label, v.locationId, v.agentId, v.transferE164, v.active, v.expectedRevision],
              )
            ).rows[0],
          );
          if (!row) {
            await loadNumber(tx, ctx, id);
            throw new AppError("CONFLICT", 409);
          }
          await audit(tx, ctx, "phone_number.updated", "phone_number", id);
          return { ref: { id }, data: row };
        },
        (ref) => loadNumber(tx, ctx, ref.id as string),
      );
    }
    return;
  }
  if (path === "/calls" && method === "GET") {
    const v = callList.parse(Object.fromEntries(query));
    const limit = v.limit ?? 30;
    const after = parseCursor(v.cursor);
    const rows = (
      await tx.query(
        `select ${LIST_SUMMARY} from app.call c left join app.call_summary s on s.org_id=c.org_id and s.call_id=c.id where c.org_id=$1 and ($2::timestamptz is null or (c.started_at,c.id)<($2,$3::uuid))
           and ($5::uuid is null or c.contact_id=$5) and ($6::text is null or ($6='known')=(c.contact_id is not null))
         order by c.started_at desc,c.id desc limit $4`,
        [ctx.orgId, after?.at ?? null, after?.id ?? null, limit + 1, v.contact ?? null, v.caller ?? null],
      )
    ).rows;
    return {
      items: rows.slice(0, limit),
      nextCursor: rows.length > limit ? cursorOf(rows[limit - 1]) : null,
    };
  }
  const one = path.match(/^\/calls\/([^/]+)$/);
  if (one && method === "GET") {
    const id = uuid.parse(one[1]);
    const row = (
      await tx.query(
        `select ${SUMMARY},disclosure_played_at,recording_enabled,contact_id from app.call where org_id=$1 and id=$2`,
        [ctx.orgId, id],
      )
    ).rows[0];
    if (!row) throw new AppError("NOT_FOUND", 404);
    // Every role reads contacts, so every role gets the link to the caller's.
    const { contact_id: contactId, ...callRow } = row;
    const contact = contactId
      ? ((
          await tx.query("select id,name from app.contact where org_id=$1 and id=$2", [ctx.orgId, contactId])
        ).rows[0] ?? null)
      : null;
    // Words are for managers; RLS enforces the same, this keeps the shape clear.
    const words = ctx.role !== "staff";
    return {
      ...callRow,
      contact,
      turns: words
        ? (
            await tx.query(
              "select id,input,answer,state,created_at from app.call_turn where org_id=$1 and call_id=$2 order by created_at,id limit 200",
              [ctx.orgId, id],
            )
          ).rows
        : null,
      // Every role: the follow-up items, from app.follow_up, not the proposals.
      ...(await followUpsOf(tx, ctx, "call", id).then((f) => ({ followUps: f.items, followUpsMore: f.more }))),
      // Every role: the summary never quotes the caller.
      summary: await aiSummary(tx, ctx, id),
    };
  }
  const edit = path.match(/^\/calls\/([^/]+)\/summary$/);
  if (edit && method === "PATCH") {
    manager(ctx);
    const id = uuid.parse(edit[1]);
    const v = callSummaryUpdate.parse(body);
    return command(
      tx, ctx, key, "updateCallSummary", { id, ...v },
      async () => {
        const cur = (
          await tx.query("select state from app.call_summary where org_id=$1 and call_id=$2 for update", [ctx.orgId, id])
        ).rows[0];
        if (!cur) throw new AppError("NOT_FOUND", 404);
        if (cur.state !== "done") throw new AppError("SUMMARY_NOT_READY", 409);
        const done = await tx.query(
          "update app.call_summary set reason_en=$3,reason_ms=$3,outcome_en=$4,outcome_ms=$4,next_step_en=$5,next_step_ms=$5,edited=true,edited_at=now(),revision=revision+1 where org_id=$1 and call_id=$2 and revision=$6",
          [ctx.orgId, id, v.reason, v.outcome, v.nextStep, v.expectedRevision],
        );
        if (!done.rowCount) throw new AppError("CONFLICT", 409);
        await audit(tx, ctx, "call_summary.updated", "call", id);
        return { ref: { id }, data: (await aiSummary(tx, ctx, id))! };
      },
      async (ref) => (await aiSummary(tx, ctx, ref.id as string))!,
    );
  }
}
