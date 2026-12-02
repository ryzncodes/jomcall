// The operator's "assign a bought number to a workspace" step
// (scripts/hosted/phone-assign.ts; infra/hosted/RUNBOOK.md step 11). It
// replaces the hand-written insert the operator ran in the SQL editor,
// which had no plan check. In one transaction:
//   * a number already active in this workspace is left as it is;
//   * a number active in another workspace is refused (NUMBER_IN_USE);
//   * the workspace's plan must cover one more active number, read from
//     app_private.plan_entitlements at the database clock, as the phone line
//     reads it at admission (PLAN_REQUIRED with no number in the plan,
//     NUMBER_LIMIT when every included number is in use);
//   * the number goes on the workspace's main branch and its published
//     agent (else its oldest agent), as the old insert did;
//   * the workspace's own switched-off row for the same number is switched
//     back on instead of adding a second row.
// Switching a number on answers an open number request (the trigger from
// 20261120100000_phone_number_request.sql), and the engine then emails the
// owners. Audit action phone_number.assigned_by_operator.
import type pg from "pg";

export type AssignRefusal =
  | "INVALID_NUMBER"
  | "INVALID_LABEL"
  | "INVALID_OPERATOR"
  | "NOT_FOUND"
  | "NUMBER_IN_USE"
  | "PLAN_REQUIRED"
  | "NUMBER_LIMIT"
  | "NO_LOCATION"
  | "NO_AGENT";
export type AssignResult =
  | {
      outcome: "assigned" | "reactivated" | "unchanged";
      numberId: string;
      e164: string;
      plan: string;
      phoneNumbers: number;
      activeNumbers: number;
      request: string | null;
    }
  | { outcome: "refused"; code: AssignRefusal; plan?: string; phoneNumbers?: number; activeNumbers?: number };

const E164 = /^\+[1-9][0-9]{6,14}$/;
const ORG = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function operatorAssignNumber(
  db: pg.ClientBase,
  input: { org: string; e164: string; label: string; operator: string },
): Promise<AssignResult> {
  const { org, e164 } = input;
  const label = input.label.trim();
  const operator = input.operator.trim();
  if (!E164.test(e164)) return { outcome: "refused", code: "INVALID_NUMBER" };
  if (label.length > 80) return { outcome: "refused", code: "INVALID_LABEL" };
  if (operator.length < 2) return { outcome: "refused", code: "INVALID_OPERATOR" };
  if (!ORG.test(org)) return { outcome: "refused", code: "NOT_FOUND" };
  const one = async (sql: string, args: unknown[] = []) => (await db.query(sql, args)).rows[0];
  await db.query("begin");
  const refuse = async (r: Omit<Extract<AssignResult, { outcome: "refused" }>, "outcome">): Promise<AssignResult> => {
    await db.query("rollback");
    return { outcome: "refused", ...r };
  };
  try {
    // One assignment per number and per workspace at a time, so two runs
    // cannot both pass the count below.
    await db.query("select pg_advisory_xact_lock(hashtextextended('phone-number:'||$1,0))", [e164]);
    await db.query("select pg_advisory_xact_lock(hashtextextended('phone-assign:'||$1::text,0))", [org]);
    if (!(await one("select 1 x from app.organization where id=$1", [org]))) return await refuse({ code: "NOT_FOUND" });
    const ent = (await one("select app_private.plan_entitlements($1,now()) v", [org])).v;
    const plan = String(ent.plan ?? "payg");
    const phoneNumbers = Number(ent.phoneNumbers ?? 0);
    const activeNumbers = Number((await one("select count(*)::int n from app.phone_number where org_id=$1 and active", [org])).n);
    const request = async () =>
      ((await one("select state from app.phone_number_request where org_id=$1 order by created_at desc,id desc limit 1", [org])) ?? null)?.state ?? null;
    const held = await one("select id,org_id from app.phone_number where e164=$1 and active", [e164]);
    if (held && held.org_id !== org) return await refuse({ code: "NUMBER_IN_USE" });
    if (held) {
      const out = { outcome: "unchanged" as const, numberId: held.id as string, e164, plan, phoneNumbers, activeNumbers, request: await request() };
      await db.query("commit");
      return out;
    }
    if (phoneNumbers <= 0) return await refuse({ code: "PLAN_REQUIRED", plan, phoneNumbers, activeNumbers });
    if (activeNumbers >= phoneNumbers) return await refuse({ code: "NUMBER_LIMIT", plan, phoneNumbers, activeNumbers });
    const location = await one(
      "select id from app.location where org_id=$1 and primary_location and archived_at is null order by created_at limit 1",
      [org],
    );
    if (!location) return await refuse({ code: "NO_LOCATION" });
    const agent = await one(
      "select id from app.agent where org_id=$1 order by (published_version_id is null),created_at,id limit 1",
      [org],
    );
    if (!agent) return await refuse({ code: "NO_AGENT" });
    const off = await one(
      "select id from app.phone_number where org_id=$1 and e164=$2 and not active order by updated_at desc limit 1 for update",
      [org, e164],
    );
    let numberId: string;
    let outcome: "assigned" | "reactivated";
    if (off) {
      await db.query(
        "update app.phone_number set active=true,label=$2,location_id=$3,agent_id=$4,revision=revision+1,updated_at=now() where id=$1",
        [off.id, label, location.id, agent.id],
      );
      numberId = off.id;
      outcome = "reactivated";
    } else {
      numberId = (
        await one("insert into app.phone_number(org_id,location_id,agent_id,e164,label)values($1,$2,$3,$4,$5)returning id", [
          org,
          location.id,
          agent.id,
          e164,
          label,
        ])
      ).id;
      outcome = "assigned";
    }
    await db.query(
      "insert into app.audit_log(org_id,action,target_type,target_id,metadata)values($1,'phone_number.assigned_by_operator','phone_number',$2,$3)",
      [org, numberId, JSON.stringify({ e164, plan, outcome, operator })],
    );
    const out = { outcome, numberId, e164, plan, phoneNumbers, activeNumbers: activeNumbers + 1, request: await request() };
    await db.query("commit");
    return out;
  } catch (e) {
    await db.query("rollback").catch(() => {});
    throw e;
  }
}
