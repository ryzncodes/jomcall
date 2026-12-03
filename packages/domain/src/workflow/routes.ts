import type { PoolClient } from "pg";
import { AppError, uuid, type TenantContext } from "../../../contracts/src/index.ts";
import {
  workflowCreate,
  workflowSave,
  workflowPublish,
  workflowEnable,
  type WorkflowDetail,
  type WorkflowList,
  type WorkflowSummary,
} from "../../../contracts/src/workflow.ts";
import { command, audit } from "../../../db/src/receipts.ts";
import { namespace } from "../authorization.ts";

// Callback workflows (outbound design, section 7). Every member reads;
// owners and admins write through the app_private functions, which check
// the role, the revision and, on publish, the definition.
const REFUSALS: Record<string, [string, number]> = {
  NOT_FOUND: ["NOT_FOUND", 404],
  FORBIDDEN: ["FORBIDDEN", 403],
  CONFLICT: ["CONFLICT", 409],
  INVALID_NAME: ["INVALID_NAME", 422],
  INVALID_TRIGGER: ["INVALID_TRIGGER", 422],
  INVALID_HOURS: ["INVALID_HOURS", 422],
  INVALID_STEPS: ["INVALID_STEPS", 422],
  TEMPLATE_UNUSABLE: ["TEMPLATE_UNUSABLE", 422],
  NOT_PUBLISHED: ["NOT_PUBLISHED", 409],
  TOO_MANY_WORKFLOWS: ["TOO_MANY_WORKFLOWS", 409],
};
async function sql<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (e) {
    const m = (e as { message?: string }).message ?? "";
    const r = REFUSALS[m];
    if (r) throw new AppError(r[0], r[1]);
    throw e;
  }
}

const SUMMARY = `select w.id,w.name,w.trigger,w.enabled,w.revision,
  case when v.id is not null then jsonb_build_object('number',v.number,'publishedAt',v.published_at) end as published,
  (select count(*)::int from app.workflow_run q where q.org_id=w.org_id and q.workflow_id=w.id and q.state='active') as "activeRuns",
  (v.id is null or v.definition<>jsonb_build_object('hours',w.draft->'hours','steps',w.draft->'steps')) as "draftChanged",
  w.draft,v.definition as "publishedDefinition"
 from app.workflow w left join app.workflow_revision v on v.org_id=w.org_id and v.id=w.published_revision_id
 where w.org_id=$1`;

function summary(row: Record<string, unknown>): WorkflowSummary {
  const { draft: _d, publishedDefinition: _p, ...rest } = row;
  return rest as WorkflowSummary;
}

export async function loadWorkflow(tx: PoolClient, ctx: TenantContext, id: string): Promise<WorkflowDetail> {
  const row = (await tx.query(`${SUMMARY} and w.id=$2`, [ctx.orgId, id])).rows[0];
  if (!row) throw new AppError("NOT_FOUND", 404);
  // The latest 30 runs, each with its steps; contacts awaiting deletion are
  // left out (their runs go with them).
  const runs = (
    await tx.query(
      `select q.id,q.state,q.stop_reason as "stopReason",v.number as "revisionNumber",q.started_at as "startedAt",
        q.finished_at as "finishedAt",case when q.state='active' then q.next_at end as "nextAt",
        case when c.id is not null then jsonb_build_object('id',c.id,'name',c.name) end as contact,
        q.call_id as "callId",q.follow_up_id as "followUpId",
        coalesce((select jsonb_agg(jsonb_build_object('index',s.step_index,'kind',s.kind,'outcome',s.outcome,'reason',s.reason,
          'at',s.created_at,'followUpId',s.follow_up_id) order by s.step_index) from app.workflow_step s where s.org_id=q.org_id and s.run_id=q.id),'[]'::jsonb) as steps
       from app.workflow_run q
       join app.workflow_revision v on v.org_id=q.org_id and v.id=q.revision_id
       left join app.contact c on c.org_id=q.org_id and c.id=q.contact_id
       where q.org_id=$1 and q.workflow_id=$2 and (c.id is null or not c.deletion_pending)
       order by q.started_at desc,q.id desc limit 30`,
      [ctx.orgId, id],
    )
  ).rows;
  return { ...summary(row), draft: row.draft, publishedDefinition: row.publishedDefinition, runs } as WorkflowDetail;
}

export async function workflowRoute(
  tx: PoolClient,
  ctx: TenantContext,
  method: string,
  path: string,
  body: unknown,
  key: string,
): Promise<unknown | undefined> {
  if (path === "/workflows" && method === "GET") {
    const items = (await tx.query(`${SUMMARY} order by w.created_at,w.id`, [ctx.orgId])).rows.map(summary);
    const whatsappConnected =
      (await tx.query("select 1 from app.whatsapp_channel where org_id=$1 and state='connected' limit 1", [ctx.orgId])).rowCount! > 0;
    const templates = (
      await tx.query(
        `select t.id,t.name,t.language,t.category,t.status from app.whatsapp_template t
         where t.org_id=$1 and t.variables=0 and t.category in('utility','marketing') order by t.name,t.language`,
        [ctx.orgId],
      )
    ).rows;
    return { items, whatsappConnected, templates } satisfies WorkflowList;
  }
  if (path === "/workflows" && method === "POST") {
    const input = workflowCreate.parse(body);
    return command<WorkflowDetail>(tx, ctx, key, "workflow.create", input, async () => {
      const id = (
        await sql(
          tx.query("select app_private.workflow_create($1,$2,$3,$4) id", [
            input.name,
            input.trigger,
            input.draft,
            namespace(),
          ]),
        )
      ).rows[0].id as string;
      await audit(tx, ctx, "workflow.create", "workflow", id, { trigger: input.trigger });
      return { ref: { id }, data: await loadWorkflow(tx, ctx, id) };
    }, (ref) => loadWorkflow(tx, ctx, String(ref.id)));
  }
  const one = path.match(/^\/workflows\/([^/]+)(?:\/(publish|enabled))?$/);
  if (!one) return undefined;
  const id = uuid.parse(one[1]);
  if (!one[2] && method === "GET") return loadWorkflow(tx, ctx, id);
  if (!one[2] && method === "PUT") {
    const input = workflowSave.parse({ ...(body as object), id });
    return command<WorkflowDetail>(tx, ctx, key, "workflow.save", input, async () => {
      await sql(
        tx.query("select app_private.workflow_save($1,$2,$3,$4)", [id, input.name, input.draft, input.expectedRevision]),
      );
      await audit(tx, ctx, "workflow.save", "workflow", id, {});
      return { ref: { id }, data: await loadWorkflow(tx, ctx, id) };
    }, () => loadWorkflow(tx, ctx, id));
  }
  if (one[2] === "publish" && method === "POST") {
    const input = workflowPublish.parse({ ...(body as object), id });
    return command<WorkflowDetail>(tx, ctx, key, "workflow.publish", input, async () => {
      await sql(tx.query("select app_private.workflow_publish($1,$2)", [id, input.expectedRevision]));
      await audit(tx, ctx, "workflow.publish", "workflow", id, {});
      return { ref: { id }, data: await loadWorkflow(tx, ctx, id) };
    }, () => loadWorkflow(tx, ctx, id));
  }
  if (one[2] === "enabled" && method === "POST") {
    const input = workflowEnable.parse({ ...(body as object), id });
    return command<WorkflowDetail>(tx, ctx, key, "workflow.enable", input, async () => {
      await sql(
        tx.query("select app_private.workflow_set_enabled($1,$2,$3)", [id, input.enabled, input.expectedRevision]),
      );
      await audit(tx, ctx, input.enabled ? "workflow.on" : "workflow.off", "workflow", id, {});
      return { ref: { id }, data: await loadWorkflow(tx, ctx, id) };
    }, () => loadWorkflow(tx, ctx, id));
  }
  return undefined;
}
