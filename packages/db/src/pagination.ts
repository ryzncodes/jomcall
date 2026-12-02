import { z } from "zod";
import type { PoolClient } from "pg";
import { AppError } from "../../contracts/src/index.ts";
const params = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
    search: z.string().max(200).default(""),
    cursor: z.string().max(2048).optional(),
    // Contacts only: one tag, one lead status.
    tag: z.string().trim().toLowerCase().min(1).max(32).optional(),
    status: z
      .enum(["new", "follow_up", "booked", "customer", "not_interested"])
      .optional(),
  })
  .strict();
const cursorShape = z
  .object({
    orgId: z.uuid(),
    scope: z.string(),
    search: z.string(),
    at: z.iso.datetime({ offset: true }),
    id: z.uuid(),
  })
  .strict();
const tables = {
  contacts: "contact",
  notes: "contact_note",
  consents: "consent_record",
  audit: "audit_log",
  versions: "agent_version",
  ledger: "wallet_ledger",
  usage: "usage_event",
  topups: "billing_topup",
  receipts: "billing_receipt",
} as const;
// Filters ride in the cursor's search text, so a cursor never crosses into
// a differently filtered list.
function filterKey(p: { tag?: string; status?: string }) {
  return p.tag === undefined && p.status === undefined
    ? ""
    : "|tag=" + (p.tag ?? "") + "|status=" + (p.status ?? "");
}
export async function page(
  tx: PoolClient,
  orgId: string,
  kind: keyof typeof tables,
  query: URLSearchParams,
  resource?: string,
) {
  const p = params.parse(Object.fromEntries(query));
  const scope = kind + (resource ? ":" + resource : "");
  let after: z.infer<typeof cursorShape> | null = null;
  if (p.cursor) {
    try {
      after = cursorShape.parse(
        JSON.parse(Buffer.from(p.cursor, "base64url").toString()),
      );
    } catch {
      throw new AppError("INVALID_CURSOR", 422);
    }
    if (
      after.orgId !== orgId ||
      after.scope !== scope ||
      after.search !== p.search + filterKey(p)
    )
      throw new AppError("INVALID_CURSOR", 422);
  }
  const values: unknown[] = [orgId];
  let where = "org_id=$1";
  if (resource) {
    values.push(resource);
    where += ` and ${kind === "versions" ? "agent_id" : "contact_id"}=$${values.length}`;
  }
  if (p.search) {
    if (kind !== "contacts") throw new AppError("INVALID_SEARCH", 422);
    values.push("%" + p.search.replace(/[\\%_]/g, "\\$&") + "%");
    where += ` and (name ilike $${values.length} or phone_e164 ilike $${values.length} or email ilike $${values.length})`;
  }
  if (p.tag !== undefined || p.status !== undefined) {
    if (kind !== "contacts") throw new AppError("INVALID_SEARCH", 422);
    if (p.tag !== undefined) {
      values.push(p.tag);
      where += ` and $${values.length}=any(tags)`;
    }
    if (p.status !== undefined) {
      values.push(p.status);
      where += ` and lead_status=$${values.length}`;
    }
  }
  if (after) {
    values.push(after.at, after.id);
    where += ` and (created_at,id)<($${values.length - 1},$${values.length})`;
  }
  values.push(p.limit + 1);
  const rows = (
    await tx.query(
      `select *,to_char(created_at at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as _cursor_at from app.${tables[kind]} where ${where} order by created_at desc,id desc limit $${values.length}`,
      values,
    )
  ).rows;
  const more = rows.length > p.limit,
    items = rows.slice(0, p.limit),
    last = items.at(-1);
  return {
    items: items.map(({ _cursor_at, ...row }) => row),
    nextCursor: more
      ? Buffer.from(
          JSON.stringify({
            orgId,
            scope,
            search: p.search + filterKey(p),
            at: last._cursor_at,
            id: last.id,
          }),
        ).toString("base64url")
      : null,
  };
}
