import { z } from "zod";
import { name, uuid } from "./index.ts";
export const leadStatuses = [
  "new",
  "follow_up",
  "booked",
  "customer",
  "not_interested",
] as const;
export const contactSources = [
  "phone",
  "whatsapp",
  "walk_in",
  "referral",
  "social",
  "website",
  "import",
  "other",
] as const;
export const fieldKinds = [
  "text",
  "number",
  "date",
  "choice",
  "yes_no",
] as const;
export const MAX_CUSTOM_FIELDS = 10;
export const MAX_TAGS = 20;
export const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .regex(/^[^@\s]+@[^@\s]+\.[^@\s]+$/);
export const tag = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(32)
  .regex(/^[^,;\r\n\t]+$/);
export const tags = z
  .array(tag)
  .max(MAX_TAGS)
  .transform((list) => [...new Set(list)]);
// A custom value as typed: text, a number, a date (YYYY-MM-DD), a choice or
// yes/no. Checked against the field's kind on the server; null clears it.
export const customValue = z.union([
  z.string().max(500),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
export const customValues = z.record(uuid, customValue);
export const contactFields = {
  name,
  phone: z
    .string()
    .trim()
    .regex(/^\+[1-9][0-9]{1,14}$/)
    .nullable(),
  preferredLanguage: z.enum(["ms", "en", "zh"]),
  // Optional, so older callers keep working; absent means unchanged.
  email: email.nullable().optional(),
  tags: tags.optional(),
  leadStatus: z.enum(leadStatuses).nullable().optional(),
  source: z.enum(contactSources).nullable().optional(),
  custom: customValues.optional(),
};
export const contactInput = z.object(contactFields).strict();
export const contactUpdate = z
  .object({ ...contactFields, expectedRevision: z.number().int().positive() })
  .strict();
export const noteInput = z
  .object({
    expectedRevision: z.number().int().positive(),
    text: z.string().trim().min(1).max(5000),
  })
  .strict();
export const consentInput = z
  .object({
    expectedRevision: z.number().int().positive(),
    channel: z.enum(["phone", "whatsapp"]),
    purpose: z.enum(["service", "marketing"]),
    granted: z.boolean(),
    source: z.string().trim().min(1).max(2000),
    evidence: z.string().trim().min(1).max(2000),
  })
  .strict();
export const dncInput = z
  .object({
    expectedRevision: z.number().int().positive(),
    enabled: z.boolean(),
    reason: z.string().trim().min(1).max(2000),
  })
  .strict();

// One contact's history, newest first (contact timeline design, 2026-11-24).
export const timelineKinds = [
  "call",
  "chat",
  "booking",
  "note",
  "consent",
  "follow_up",
] as const;
export const timelineInput = z
  .object({
    id: uuid,
    cursor: z.string().max(600).optional(),
    // One kind only, and/or entries whose words contain the text.
    kind: z.enum(timelineKinds).optional(),
    q: z.string().trim().min(1).max(100).optional(),
  })
  .strict();
type Entry<K extends string, T> = { kind: K; id: string; at: string } & T;
export type TimelineEntry =
  // The call screen's summary facts only: never what was said.
  | Entry<
      "call",
      {
        state: "active" | "ended" | "refused";
        refusal: string | null;
        outcome: string | null;
        duration_seconds: number | null;
        after_hours: boolean;
        transfer_result: string | null;
        // The AI summary's reason once written, as on the call list.
        reason_en: string | null;
        reason_ms: string | null;
      }
    >
  // One entry per WhatsApp conversation, sorted by its latest message.
  | Entry<
      "chat",
      {
        state: string;
        owner: string;
        needs_attention: boolean;
        last_author: "customer" | "agent" | "staff" | "system" | null;
        last_kind: "text" | "template" | "media" | "unsupported" | null;
        // At most 200 characters; empty for media.
        last_body: string | null;
      }
    >
  | Entry<
      "booking",
      {
        title: string;
        start_at: string;
        status: "requested" | "confirmed" | "cancelled";
      }
    >
  | Entry<"note", { text: string }>
  | Entry<
      "consent",
      { channel: string; purpose: string; granted: boolean; evidence: string }
    >
  | Entry<
      "follow_up",
      {
        follow_up_kind: "booking" | "message" | "handoff";
        source: "call" | "whatsapp";
        state: "open" | "done" | "dismissed";
        due_at: string | null;
        // Where it came from; a closed item links there, where it shows in
        // every state (the follow-up page opens open items only).
        call_id: string | null;
        conversation_id: string | null;
        // What the customer said or asked for, at most 200 characters.
        text: string | null;
      }
    >;
export type ContactTimeline = {
  items: TimelineEntry[];
  next: string | null;
  // First page only: the contact's open follow-up items, oldest first, at
  // most 10, so an old open item is never buried. Null on later pages.
  open: TimelineEntry[] | null;
};

// Owner-defined contact fields (contact fields design, 2026-12-03).
const fieldLabel = z.string().trim().min(1).max(40);
const fieldOptions = z.array(z.string().trim().min(1).max(60)).max(20);
export const fieldInput = z
  .object({
    label: fieldLabel,
    kind: z.enum(fieldKinds),
    options: fieldOptions.default([]),
  })
  .strict();
export const fieldUpdate = z
  .object({
    id: uuid,
    expectedRevision: z.number().int().positive(),
    label: fieldLabel,
    options: fieldOptions,
    position: z.number().int().min(0).max(1000),
    archived: z.boolean(),
  })
  .strict();
export type ContactField = {
  id: string;
  label: string;
  kind: (typeof fieldKinds)[number];
  options: string[];
  position: number;
  archived: boolean;
  revision: number;
};

export const mergeInput = z
  .object({
    survivorId: uuid,
    absorbedId: uuid,
    survivorRevision: z.number().int().positive(),
    absorbedRevision: z.number().int().positive(),
  })
  .strict();
export const unmergeInput = z
  .object({ id: uuid, expectedRevision: z.number().int().positive() })
  .strict();
export const distinctInput = z
  .object({ id: uuid, otherId: uuid })
  .strict();
export type DuplicateReason = "phone" | "email" | "name";
export type ContactLinks = {
  // Other active contacts with the same phone, and which one calls and
  // WhatsApp messages from it attach to (the oldest).
  sharedNumber: {
    count: number;
    primaryId: string;
    primaryName: string;
  } | null;
  suggestions: {
    id: string;
    name: string;
    phone_e164: string | null;
    email: string | null;
    revision: number;
    created_at: string;
    reasons: DuplicateReason[];
  }[];
  merges: {
    id: string;
    absorbed_name: string;
    created_at: string;
    undone_at: string | null;
    // True for the latest merge not undone: only that one can be undone.
    undoable: boolean;
  }[];
};

// CSV import: the browser parses the file and sends rows; the server plans
// and writes. Nothing of the file is stored.
export const MAX_IMPORT_ROWS = 2000;
export const importRow = z
  .object({
    name: z.string().max(200).optional(),
    phone: z.string().max(40).optional(),
    email: z.string().max(300).optional(),
    tags: z.string().max(800).optional(),
    leadStatus: z.string().max(40).optional(),
    source: z.string().max(40).optional(),
    preferredLanguage: z.string().max(20).optional(),
    doNotContact: z.string().max(20).optional(),
    custom: z.record(uuid, z.string().max(500)).optional(),
  })
  .strict();
export const importInput = z
  .object({
    rows: z.array(importRow).min(1).max(MAX_IMPORT_ROWS),
    // Required to write: the hash the preview returned for these rows.
    hash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  })
  .strict();
export type ImportPlanRow = {
  row: number;
  action: "create" | "update" | "skip" | "error";
  // update: the field keys that would change; create: the filled keys.
  fields: string[];
  contactId: string | null;
  name: string | null;
  phone: string | null;
  // error: a fixed code, e.g. NAME_OR_PHONE_REQUIRED, INVALID_EMAIL.
  error: string | null;
};
export type ImportPlan = {
  hash: string;
  counts: { create: number; update: number; skip: number; error: number };
  rows: ImportPlanRow[];
};
