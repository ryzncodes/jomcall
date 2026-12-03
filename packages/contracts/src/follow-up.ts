import { z } from "zod";
import { uuid } from "./index.ts";
import { instant } from "./booking.ts";

export const followUpView = z.enum(["open", "mine", "done"]);
export const followUpList = z
  .object({
    view: followUpView.default("open"),
    cursor: z.string().max(200).optional(),
  })
  .strict();
const revision = z.number().int().positive();
export const followUpClose = z
  .object({
    id: uuid,
    expectedRevision: revision,
    state: z.enum(["done", "dismissed"]),
  })
  .strict();
export const followUpReopen = z
  .object({ id: uuid, expectedRevision: revision })
  .strict();
// Confirm a booking item into JomCall's calendar and close it as done.
export const followUpConfirmBooking = z
  .object({ id: uuid, expectedRevision: revision })
  .strict();
export const followUpAssign = z
  .object({
    id: uuid,
    expectedRevision: revision,
    assigneeUserId: uuid.nullable(),
    dueAt: instant.nullable(),
  })
  .strict();

// Add a follow-up by hand (follow-up extras design, E1). Staff may assign
// only themselves; the database enforces it.
export const followUpCreate = z
  .object({
    text: z.string().trim().min(1).max(500),
    contactId: uuid.nullable().default(null),
    dueAt: instant.nullable().default(null),
    assigneeUserId: uuid.nullable().default(null),
  })
  .strict();

// Which emails a member gets (E4). Each member reads and saves their own.
export const notificationSwitches = z
  .object({
    newItems: z.boolean(),
    assigned: z.boolean(),
    overdue: z.boolean(),
    morning: z.boolean(),
    weekly: z.boolean(),
  })
  .strict();
export const notificationSave = notificationSwitches
  .extend({ expectedRevision: z.number().int().min(0) })
  .strict();
export type NotificationSettings = z.infer<typeof notificationSwitches> & {
  // 0 until the member first saves (the defaults apply).
  revision: number;
};

export type FollowUp = {
  id: string;
  kind: "booking" | "message" | "handoff" | "task";
  source: "call" | "whatsapp" | "manual" | "workflow";
  details: Record<string, unknown>;
  state: "open" | "done" | "dismissed";
  revision: number;
  created_at: string;
  due_at: string | null;
  closed_at: string | null;
  closed_by: string | null;
  assignee: { userId: string; name: string } | null;
  // Who added a manual item (shown by email, as the assignee is).
  created_by: { userId: string; name: string } | null;
  booking_id: string | null;
  // The linked booking's start while it is confirmed (reopen cancels it).
  booking_start_at: string | null;
  contact: { id: string; name: string; phone: string | null } | null;
  call_id: string | null;
  conversation_id: string | null;
  // A callback workflow task's caller number, for a caller with no contact.
  caller: string | null;
};
export type FollowUpPage = { items: FollowUp[]; next: string | null };
export type FollowUpCount = { open: number; mine: number };
