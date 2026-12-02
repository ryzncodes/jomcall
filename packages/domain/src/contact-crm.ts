// Contact fields, duplicates, merge and unmerge, CSV import and export
// (docs/superpowers/specs/2026-12-03-contact-fields-design.md).
//
// Owner decisions (2026-12-02): import fills empty fields only and adds
// tags; do-not-contact is only ever turned on by import, never off, and no
// consent is imported. Owners and admins import, export, merge, unmerge and
// define fields; every member edits a contact's fields and marks a pair "not
// the same person". Import sends nothing to anyone.
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import {
  AppError,
  uuid,
  type TenantContext,
} from "../../contracts/src/index.ts";
import {
  contactSources,
  distinctInput,
  email as emailShape,
  fieldInput,
  fieldUpdate,
  importInput,
  leadStatuses,
  MAX_TAGS,
  mergeInput,
  tag as tagShape,
  unmergeInput,
  type ContactField,
  type ContactLinks,
  type ImportPlan,
  type ImportPlanRow,
} from "../../contracts/src/contacts.ts";
import { EXPORT_HEADERS, safeCell, toCsv, unsafeCell } from "../../contracts/src/csv.ts";
import { audit, command } from "../../db/src/receipts.ts";
import { manager } from "./authorization.ts";
import { toE164 } from "./phone/numbers.ts";

type Custom = Record<string, string | number | boolean>;
type FieldRow = ContactField;

export async function activeFields(tx: PoolClient, orgId: string) {
  return (
    await tx.query<FieldRow>(
      "select id,label,kind,options,position,archived,revision from app.contact_field where org_id=$1 order by archived,position,created_at,id",
      [orgId],
    )
  ).rows;
}

const YES = new Set(["yes", "y", "ya", "true", "1", "on", "betul"]);
const NO = new Set(["no", "n", "tidak", "tak", "false", "0", "off", ""]);

// One custom value, checked against its field's kind. Throws
// INVALID_FIELD_VALUE; returns null for an empty value.
export function fieldValue(
  field: FieldRow,
  value: unknown,
): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const bad = () => {
    throw new AppError("INVALID_FIELD_VALUE", 422);
  };
  switch (field.kind) {
    case "text":
      return typeof value === "string" ? value.trim().slice(0, 500) : bad();
    case "number": {
      const n =
        typeof value === "number"
          ? value
          : typeof value === "string" && /^-?[0-9]+(\.[0-9]+)?$/.test(value.trim().replace(/,/g, ""))
            ? Number(value.trim().replace(/,/g, ""))
            : NaN;
      return Number.isFinite(n) ? n : bad();
    }
    case "date": {
      if (typeof value !== "string") return bad();
      const v = value.trim();
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
      if (!m) return bad();
      const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
      return d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3] ? v : bad();
    }
    case "choice": {
      if (typeof value !== "string") return bad();
      const hit = field.options.find(
        (o) => o.toLowerCase() === value.trim().toLowerCase(),
      );
      return hit ?? bad();
    }
    case "yes_no": {
      if (typeof value === "boolean") return value;
      if (typeof value !== "string") return bad();
      const v = value.trim().toLowerCase();
      return YES.has(v) ? true : NO.has(v) ? false : bad();
    }
  }
}

// Applies typed custom values over `base`. Unknown or archived fields are
// refused, except that clearing a value is always allowed.
export function applyCustom(
  fields: FieldRow[],
  input: Record<string, unknown>,
  base: Custom,
): Custom {
  const out: Custom = { ...base };
  for (const [id, raw] of Object.entries(input)) {
    const field = fields.find((f) => f.id === id);
    const value = field && !field.archived ? fieldValue(field, raw) : null;
    if (value === null) {
      if (!field && raw !== null) throw new AppError("UNKNOWN_FIELD", 422);
      if (field?.archived && raw !== null && raw !== "")
        throw new AppError("UNKNOWN_FIELD", 422);
      delete out[id];
    } else out[id] = value;
  }
  return out;
}

const SQL_REFUSALS: Record<string, number> = {
  INVALID_MERGE: 422,
  DELETION_PENDING: 409,
  PRIVACY_PENDING: 409,
  CALL_ACTIVE: 409,
  MERGE_NOT_LATEST: 409,
  FIELD_LIMIT: 409,
};
async function guarded<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (
      e instanceof Error &&
      !(e instanceof AppError) &&
      Object.hasOwn(SQL_REFUSALS, e.message)
    )
      throw new AppError(e.message, SQL_REFUSALS[e.message]);
    throw e;
  }
}

export async function contactLinks(
  tx: PoolClient,
  ctx: TenantContext,
  contact: { id: string; name: string; phone_e164: string | null; email: string | null },
): Promise<ContactLinks> {
  let sharedNumber: ContactLinks["sharedNumber"] = null;
  if (contact.phone_e164) {
    const same = (
      await tx.query(
        "select id,name from app.contact where org_id=$1 and phone_e164=$2 and not deletion_pending order by created_at,id",
        [ctx.orgId, contact.phone_e164],
      )
    ).rows;
    if (same.length > 1)
      sharedNumber = {
        count: same.length - 1,
        primaryId: same[0].id,
        primaryName: same[0].name,
      };
  }
  const suggestions = (
    await tx.query(
      `with me as(select $2::uuid as id,$3::text as phone,lower($4::text) as email,lower(regexp_replace($5::text,'\\s+','','g')) as name)
       select c.id,c.name,c.phone_e164,c.email,c.revision,c.created_at,
        (c.phone_e164 is not null and c.phone_e164=me.phone) as same_phone,
        (c.email is not null and lower(c.email)=me.email) as same_email,
        (lower(regexp_replace(c.name,'\\s+','','g'))=me.name) as same_name
       from app.contact c,me where c.org_id=$1 and c.id<>me.id and not c.deletion_pending
        and(c.phone_e164=me.phone or lower(c.email)=me.email or lower(regexp_replace(c.name,'\\s+','','g'))=me.name)
        and not exists(select 1 from app.contact_distinct d where d.org_id=$1 and d.a=least(c.id,me.id) and d.b=greatest(c.id,me.id))
       order by same_phone desc,same_email desc,c.created_at,c.id limit 10`,
      [ctx.orgId, contact.id, contact.phone_e164, contact.email, contact.name],
    )
  ).rows.map((r) => ({
    id: r.id,
    name: r.name,
    phone_e164: r.phone_e164,
    email: r.email,
    revision: r.revision,
    created_at: r.created_at,
    reasons: [
      ...(r.same_phone ? ["phone" as const] : []),
      ...(r.same_email ? ["email" as const] : []),
      ...(r.same_name ? ["name" as const] : []),
    ],
  }));
  const merges = (
    await tx.query(
      "select id,absorbed_name,created_at,undone_at from app.contact_merge where org_id=$1 and survivor_id=$2 order by created_at desc,id desc limit 20",
      [ctx.orgId, contact.id],
    )
  ).rows;
  const latest = merges.find((m) => !m.undone_at)?.id;
  return {
    sharedNumber,
    suggestions,
    merges: merges.map((m) => ({ ...m, undoable: m.id === latest })),
  };
}

// --- CSV import -----------------------------------------------------------

const STATUS_WORDS: Record<string, (typeof leadStatuses)[number]> = {
  new: "new",
  baharu: "new",
  baru: "new",
  follow_up: "follow_up",
  "follow up": "follow_up",
  "perlu susulan": "follow_up",
  susulan: "follow_up",
  booked: "booked",
  "sudah tempah": "booked",
  customer: "customer",
  pelanggan: "customer",
  not_interested: "not_interested",
  "not interested": "not_interested",
  "tidak berminat": "not_interested",
};
const SOURCE_WORDS: Record<string, (typeof contactSources)[number]> = {
  ...Object.fromEntries(contactSources.map((s) => [s, s])),
  "walk in": "walk_in",
  "walk-in": "walk_in",
  rujukan: "referral",
  "media sosial": "social",
  "laman web": "website",
  lain: "other",
  "lain-lain": "other",
};
const LANGUAGES: Record<string, "ms" | "en" | "zh"> = {
  ms: "ms",
  bm: "ms",
  malay: "ms",
  melayu: "ms",
  "bahasa melayu": "ms",
  en: "en",
  english: "en",
  inggeris: "en",
  zh: "zh",
  mandarin: "zh",
  chinese: "zh",
  cina: "zh",
};

type Clean = {
  name: string | null;
  phone: string | null;
  email: string | null;
  tags: string[];
  leadStatus: string | null;
  source: string | null;
  language: "ms" | "en" | "zh" | null;
  dnc: boolean;
  custom: Custom;
};

function word(v: string | undefined) {
  return unsafeCell(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

// One row cleaned, or an error code.
function cleanRow(
  row: z.infer<typeof importInput>["rows"][number],
  fields: FieldRow[],
): Clean | string {
  const text = (v: string | undefined) => {
    const t = unsafeCell(v ?? "").trim();
    return t === "" ? null : t;
  };
  const name = text(row.name);
  if (name && name.length > 120) return "NAME_TOO_LONG";
  const rawPhone = text(row.phone);
  const phone = rawPhone ? toE164(rawPhone) : null;
  if (rawPhone && !phone) return "INVALID_PHONE";
  if (!name && !phone) return "NAME_OR_PHONE_REQUIRED";
  const rawEmail = text(row.email);
  let email: string | null = null;
  if (rawEmail) {
    const e = emailShape.safeParse(rawEmail);
    if (!e.success) return "INVALID_EMAIL";
    email = e.data;
  }
  const tags: string[] = [];
  for (const t of (text(row.tags) ?? "").split(/[,;|]/)) {
    if (!t.trim()) continue;
    const p = tagShape.safeParse(t);
    if (!p.success) return "INVALID_TAG";
    if (!tags.includes(p.data)) tags.push(p.data);
  }
  if (tags.length > MAX_TAGS) return "TOO_MANY_TAGS";
  const s = word(row.leadStatus);
  const leadStatus = s ? (STATUS_WORDS[s] ?? STATUS_WORDS[s.replace(/ /g, "_")]) : null;
  if (s && !leadStatus) return "INVALID_LEAD_STATUS";
  const src = word(row.source);
  const source = src ? SOURCE_WORDS[src] : null;
  if (src && !source) return "INVALID_SOURCE";
  const l = word(row.preferredLanguage);
  const language = l ? LANGUAGES[l] : null;
  if (l && !language) return "INVALID_LANGUAGE";
  const d = word(row.doNotContact);
  if (d && !YES.has(d) && !NO.has(d)) return "INVALID_DO_NOT_CONTACT";
  let custom: Custom = {};
  try {
    const typed = Object.fromEntries(
      Object.entries(row.custom ?? {}).map(([k, v]) => [k, unsafeCell(v)]),
    );
    custom = applyCustom(fields, typed, {});
  } catch (e) {
    return e instanceof AppError ? e.code : "INVALID_FIELD_VALUE";
  }
  return {
    name,
    phone,
    email,
    tags,
    leadStatus,
    source,
    language,
    dnc: YES.has(d),
    custom,
  };
}

type Existing = {
  id: string;
  name: string;
  phone_e164: string;
  email: string | null;
  tags: string[];
  lead_status: string | null;
  source: string | null;
  custom: Custom;
  do_not_contact: boolean;
};
type Change = {
  plan: ImportPlanRow;
  clean?: Clean;
  existing?: Existing;
  set?: Partial<Record<string, unknown>>;
};

// A placeholder name a call or chat gave: the number itself, or
// "Caller <number>". Import treats it as empty.
function placeholderName(c: { name: string; phone_e164: string | null }) {
  return !!c.phone_e164 && (c.name === c.phone_e164 || c.name === "Caller " + c.phone_e164);
}

export async function planImport(
  tx: PoolClient,
  ctx: TenantContext,
  rows: z.infer<typeof importInput>["rows"],
): Promise<{ plan: ImportPlan; changes: Change[] }> {
  const fields = (await activeFields(tx, ctx.orgId)).filter((f) => !f.archived);
  const cleaned = rows.map((r) => cleanRow(r, fields));
  const phones = [
    ...new Set(
      cleaned.flatMap((c) => (typeof c === "object" && c.phone ? [c.phone] : [])),
    ),
  ];
  const existing = new Map<string, Existing>();
  if (phones.length)
    for (const r of (
      await tx.query<Existing>(
        "select id,name,phone_e164,email,tags,lead_status,source,custom,do_not_contact from app.contact where org_id=$1 and phone_e164=any($2) and not deletion_pending order by created_at,id",
        [ctx.orgId, phones],
      )
    ).rows)
      if (!existing.has(r.phone_e164)) existing.set(r.phone_e164, r);
  const seen = new Set<string>();
  const changes: Change[] = cleaned.map((c, i) => {
    const base = { row: i + 1, contactId: null, fields: [], error: null };
    if (typeof c === "string")
      return {
        plan: {
          ...base,
          action: "error",
          name: unsafeCell(rows[i].name ?? "").trim().slice(0, 120) || null,
          phone: null,
          error: c,
        },
      };
    const who = { name: c.name, phone: c.phone };
    if (c.phone && seen.has(c.phone))
      return {
        plan: { ...base, ...who, action: "error", error: "DUPLICATE_IN_FILE" },
      };
    if (c.phone) seen.add(c.phone);
    const e = c.phone ? existing.get(c.phone) : undefined;
    if (!e) {
      const filled = [
        "name",
        ...(c.phone ? ["phone"] : []),
        ...(c.email ? ["email"] : []),
        ...(c.tags.length ? ["tags"] : []),
        ...(c.leadStatus ? ["leadStatus"] : []),
        "source",
        ...(c.language ? ["preferredLanguage"] : []),
        ...(c.dnc ? ["doNotContact"] : []),
        ...Object.keys(c.custom).map((k) => "custom:" + k),
      ];
      return { plan: { ...base, ...who, action: "create", fields: filled }, clean: c };
    }
    const set: Record<string, unknown> = {},
      changed: string[] = [];
    if (c.name && placeholderName(e) && c.name !== e.name) {
      set.name = c.name;
      changed.push("name");
    }
    if (c.email && !e.email) {
      set.email = c.email;
      changed.push("email");
    }
    const addTags = c.tags.filter((t) => !e.tags.includes(t));
    if (addTags.length && e.tags.length + addTags.length <= MAX_TAGS) {
      set.tags = [...e.tags, ...addTags];
      changed.push("tags");
    } else if (addTags.length)
      return {
        plan: { ...base, ...who, contactId: e.id, action: "error", error: "TOO_MANY_TAGS" },
      };
    if (c.leadStatus && !e.lead_status) {
      set.lead_status = c.leadStatus;
      changed.push("leadStatus");
    }
    if (c.source && !e.source) {
      set.source = c.source;
      changed.push("source");
    }
    const addCustom = Object.fromEntries(
      Object.entries(c.custom).filter(([k]) => !(k in (e.custom ?? {}))),
    );
    if (Object.keys(addCustom).length) {
      set.custom = { ...e.custom, ...addCustom };
      changed.push(...Object.keys(addCustom).map((k) => "custom:" + k));
    }
    if (c.dnc && !e.do_not_contact) {
      set.do_not_contact = true;
      changed.push("doNotContact");
    }
    return {
      plan: {
        ...base,
        name: c.name ?? e.name,
        phone: c.phone,
        contactId: e.id,
        action: changed.length ? "update" : "skip",
        fields: changed,
      },
      clean: c,
      existing: e,
      set,
    };
  });
  const counts = { create: 0, update: 0, skip: 0, error: 0 };
  for (const c of changes) counts[c.plan.action]++;
  const hash = createHash("sha256")
    .update(ctx.orgId + "\n" + JSON.stringify(rows))
    .digest("hex");
  return { plan: { hash, counts, rows: changes.map((c) => c.plan) }, changes };
}

async function writeImport(tx: PoolClient, ctx: TenantContext, changes: Change[]) {
  const user = ctx.identity.userId;
  for (const c of changes) {
    if (c.plan.action === "create" && c.clean) {
      const v = c.clean;
      const row = (
        await tx.query(
          `insert into app.contact(org_id,name,phone_e164,preferred_language,email,tags,lead_status,source,custom,do_not_contact)
           values($1,$2,$3,coalesce($4,'ms'),$5,$6,$7,$8,$9,$10)returning id`,
          [
            ctx.orgId,
            v.name ?? v.phone,
            v.phone,
            v.language,
            v.email,
            v.tags,
            v.leadStatus,
            v.source ?? "import",
            v.custom,
            v.dnc,
          ],
        )
      ).rows[0];
      c.plan.contactId = row.id;
      if (v.dnc)
        await tx.query(
          "insert into app.contact_note(org_id,contact_id,text,actor_id)values($1,$2,$3,$4)",
          [ctx.orgId, row.id, "Do not contact enabled: imported from a CSV file.", user],
        );
    } else if (c.plan.action === "update" && c.existing && c.set) {
      const s = c.set;
      await tx.query(
        `update app.contact set name=coalesce($2,name),email=coalesce($3,email),tags=coalesce($4,tags),lead_status=coalesce($5,lead_status),
          source=coalesce($6,source),custom=coalesce($7,custom),do_not_contact=do_not_contact or $8,revision=revision+1,updated_at=now()
         where org_id=$9 and id=$1`,
        [
          c.existing.id,
          s.name ?? null,
          s.email ?? null,
          s.tags ?? null,
          s.lead_status ?? null,
          s.source ?? null,
          s.custom ?? null,
          s.do_not_contact === true,
          ctx.orgId,
        ],
      );
      if (s.do_not_contact === true)
        await tx.query(
          "insert into app.contact_note(org_id,contact_id,text,actor_id)values($1,$2,$3,$4)",
          [ctx.orgId, c.existing.id, "Do not contact enabled: imported from a CSV file.", user],
        );
    }
  }
}

// --- CSV export -------------------------------------------------------------

export async function exportCsv(tx: PoolClient, ctx: TenantContext) {
  const fields = await activeFields(tx, ctx.orgId);
  const consentKeys = [
    ["phone", "service"],
    ["phone", "marketing"],
    ["whatsapp", "service"],
    ["whatsapp", "marketing"],
  ] as const;
  const rows = (
    await tx.query(
      `select c.*,to_char(c.created_at at time zone 'Asia/Kuala_Lumpur','YYYY-MM-DD HH24:MI')as created_kl,(select jsonb_object_agg(k,g)from(select distinct on(channel,purpose)channel||':'||purpose as k,granted as g
         from app.consent_record r where r.org_id=c.org_id and r.contact_id=c.id order by channel,purpose,created_at desc,id desc)x)as consent
       from app.contact c where c.org_id=$1 and not c.deletion_pending order by c.created_at,c.id`,
      [ctx.orgId],
    )
  ).rows;
  const header = [
    EXPORT_HEADERS.name,
    EXPORT_HEADERS.phone,
    EXPORT_HEADERS.email,
    EXPORT_HEADERS.tags,
    EXPORT_HEADERS.leadStatus,
    EXPORT_HEADERS.source,
    EXPORT_HEADERS.preferredLanguage,
    EXPORT_HEADERS.doNotContact,
    ...fields.map((f) => f.label + (f.archived ? " (archived)" : "")),
    ...consentKeys.map(([ch, p]) => `Consent ${ch} ${p}`),
    "Created (Asia/Kuala_Lumpur)",
  ];
  const yn = (v: unknown) => (v === true ? "yes" : v === false ? "no" : "");
  const body = rows.map((r) => [
    safeCell(r.name),
    safeCell(r.phone_e164 ?? "", true),
    safeCell(r.email ?? ""),
    safeCell((r.tags as string[]).join("; ")),
    r.lead_status ?? "",
    r.source ?? "",
    r.preferred_language,
    yn(r.do_not_contact),
    ...fields.map((f) => {
      const v = (r.custom as Custom)[f.id];
      return v === undefined ? "" : typeof v === "boolean" ? yn(v) : safeCell(String(v));
    }),
    ...consentKeys.map(([ch, p]) => yn(r.consent?.[`${ch}:${p}`])),
    r.created_kl,
  ]);
  return { csv: toCsv([header, ...body]), count: rows.length };
}

// --- Routes -----------------------------------------------------------------

export async function contactCrmRoute(
  tx: PoolClient,
  ctx: TenantContext,
  method: string,
  path: string,
  body: unknown,
  key: string,
): Promise<unknown> {
  if (path === "/contact-fields" && method === "GET")
    return activeFields(tx, ctx.orgId);
  if (path === "/contact-fields" && method === "POST") {
    manager(ctx);
    const v = fieldInput.parse(body);
    if (v.kind === "choice" && !v.options.length)
      throw new AppError("OPTIONS_REQUIRED", 422);
    return command(
      tx,
      ctx,
      key,
      "contactField.create",
      v,
      () =>
        guarded(async () => {
          const exists = (
            await tx.query(
              "select 1 from app.contact_field where org_id=$1 and lower(label)=lower($2) and not archived",
              [ctx.orgId, v.label],
            )
          ).rowCount;
          if (exists) throw new AppError("FIELD_EXISTS", 409);
          const row = (
            await tx.query(
              `insert into app.contact_field(org_id,label,kind,options,position)
               values($1,$2,$3,$4,(select coalesce(max(position)+1,0) from app.contact_field where org_id=$1))
               returning id,label,kind,options,position,archived,revision`,
              [ctx.orgId, v.label, v.kind, v.kind === "choice" ? v.options : []],
            )
          ).rows[0];
          await audit(tx, ctx, "contact_field.created", "contact_field", row.id);
          return { ref: { id: row.id }, data: row };
        }),
      async (ref) =>
        (await activeFields(tx, ctx.orgId)).find((f) => f.id === ref.id)!,
    );
  }
  const field = path.match(/^\/contact-fields\/([^/]+)$/);
  if (field && method === "PATCH") {
    manager(ctx);
    const v = fieldUpdate.parse({ ...(body as object), id: field[1] });
    return command(
      tx,
      ctx,
      key,
      "contactField.update",
      v,
      () =>
        guarded(async () => {
          const cur = (
            await tx.query(
              "select * from app.contact_field where org_id=$1 and id=$2 for update",
              [ctx.orgId, v.id],
            )
          ).rows[0];
          if (!cur) throw new AppError("NOT_FOUND", 404);
          if (cur.revision !== v.expectedRevision) throw new AppError("CONFLICT", 409);
          if (cur.kind === "choice" && !v.options.length)
            throw new AppError("OPTIONS_REQUIRED", 422);
          if (!v.archived) {
            const clash = (
              await tx.query(
                "select 1 from app.contact_field where org_id=$1 and lower(label)=lower($2) and not archived and id<>$3",
                [ctx.orgId, v.label, v.id],
              )
            ).rowCount;
            if (clash) throw new AppError("FIELD_EXISTS", 409);
          }
          const row = (
            await tx.query(
              `update app.contact_field set label=$3,options=$4,position=$5,archived=$6,revision=revision+1,updated_at=now()
               where org_id=$1 and id=$2 returning id,label,kind,options,position,archived,revision`,
              [ctx.orgId, v.id, v.label, cur.kind === "choice" ? v.options : [], v.position, v.archived],
            )
          ).rows[0];
          await audit(tx, ctx, "contact_field.updated", "contact_field", v.id, {
            archived: v.archived,
          });
          return { ref: { id: v.id }, data: row };
        }),
      async (ref) =>
        (await activeFields(tx, ctx.orgId)).find((f) => f.id === ref.id)!,
    );
  }
  if (path === "/contacts/merge" && method === "POST") {
    manager(ctx);
    const v = mergeInput.parse(body);
    return command(
      tx,
      ctx,
      key,
      "contact.merge",
      v,
      () =>
        guarded(async () => {
          const r = (
            await tx.query(
              "select app_private.contact_merge($1,$2,$3,$4) as r",
              [v.survivorId, v.absorbedId, v.survivorRevision, v.absorbedRevision],
            )
          ).rows[0].r;
          await audit(tx, ctx, "contact.merged", "contact", v.survivorId, {
            mergeId: r.mergeId,
            absorbedId: v.absorbedId,
          });
          return { ref: { id: v.survivorId, mergeId: r.mergeId }, data: r };
        }),
      async (ref) => ({ mergeId: ref.mergeId, survivorId: ref.id }),
    );
  }
  const undo = path.match(/^\/contact-merges\/([^/]+)\/undo$/);
  if (undo && method === "POST") {
    manager(ctx);
    const v = unmergeInput.parse({ ...(body as object), id: undo[1] });
    return command(
      tx,
      ctx,
      key,
      "contact.unmerge",
      v,
      () =>
        guarded(async () => {
          const r = (
            await tx.query("select app_private.contact_unmerge($1,$2) as r", [
              v.id,
              v.expectedRevision,
            ])
          ).rows[0].r;
          await audit(tx, ctx, "contact.unmerged", "contact", r.survivorId, {
            mergeId: v.id,
            absorbedId: r.absorbedId,
          });
          return { ref: { id: r.survivorId, mergeId: v.id }, data: r };
        }),
      async (ref) => ({ mergeId: ref.mergeId, survivorId: ref.id }),
    );
  }
  if (path === "/contacts/import/preview" && method === "POST") {
    manager(ctx);
    const v = importInput.parse(body);
    return (await planImport(tx, ctx, v.rows)).plan;
  }
  if (path === "/contacts/import" && method === "POST") {
    manager(ctx);
    const v = importInput.parse(body);
    if (!v.hash) throw new AppError("PREVIEW_REQUIRED", 422);
    return command(
      tx,
      ctx,
      key,
      "contact.import",
      v,
      async () => {
        await tx.query("select pg_advisory_xact_lock(hashtextextended($1,0))", [
          "contact_import:" + ctx.orgId,
        ]);
        const { plan, changes } = await planImport(tx, ctx, v.rows);
        if (plan.hash !== v.hash) throw new AppError("PREVIEW_STALE", 409);
        await writeImport(tx, ctx, changes);
        // Counts only: no names, numbers or file contents in the audit.
        await audit(tx, ctx, "contact.imported", "organization", ctx.orgId, {
          ...plan.counts,
        });
        return { ref: { counts: plan.counts }, data: plan };
      },
      async (ref) => ({ hash: v.hash, counts: ref.counts, rows: [] }) as ImportPlan,
    );
  }
  if (path === "/contacts/export" && method === "GET") {
    manager(ctx);
    const { csv, count } = await exportCsv(tx, ctx);
    await audit(tx, ctx, "contact.exported", "organization", ctx.orgId, { count });
    return new Response(csv, {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="contacts.csv"',
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
      },
    });
  }
  const links = path.match(/^\/contacts\/([^/]+)\/(duplicates|distinct)$/);
  if (!links) return;
  const id = uuid.parse(links[1]);
  const contact = (
    await tx.query(
      "select id,name,phone_e164,email from app.contact where org_id=$1 and id=$2",
      [ctx.orgId, id],
    )
  ).rows[0];
  if (!contact) throw new AppError("NOT_FOUND", 404);
  if (links[2] === "duplicates" && method === "GET")
    return contactLinks(tx, ctx, contact);
  if (links[2] === "distinct" && method === "POST") {
    const v = distinctInput.parse({ ...(body as object), id });
    if (v.otherId === id) throw new AppError("INVALID_MERGE", 422);
    const other = (
      await tx.query("select 1 from app.contact where org_id=$1 and id=$2", [
        ctx.orgId,
        v.otherId,
      ])
    ).rowCount;
    if (!other) throw new AppError("NOT_FOUND", 404);
    const [a, b] = [id.toLowerCase(), v.otherId.toLowerCase()].sort();
    await tx.query(
      "insert into app.contact_distinct(org_id,a,b,actor_id)values($1,$2,$3,$4)on conflict do nothing",
      [ctx.orgId, a, b, ctx.identity.userId],
    );
    return contactLinks(tx, ctx, contact);
  }
}
