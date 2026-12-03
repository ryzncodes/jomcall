import { z } from "zod";
import { noticeDay } from "./billing-notice.ts";

// The owner/admin/assignee email for a follow-up (follow-up queue design,
// alerts, D4). It says that something needs attention, the kind, the channel
// and the time, and links to the item. Nothing of what the caller or customer
// said, no name, no number, no organization name. English, then Bahasa Melayu.
const alert = z.object({
  operationId: z.string().min(1),
  email: z.string().min(1),
  reason: z.enum(["new", "assigned", "overdue", "agent_booked"]),
  kind: z.enum(["booking", "message", "handoff", "task"]),
  source: z.enum(["call", "whatsapp", "manual", "workflow"]),
  createdAt: z.string().min(1),
  followUpId: z.string().min(1),
  // The item's workspace, so the link opens it there for a member of two.
  // Optional: a database from before 2026-12-02 does not send it.
  orgId: z.string().uuid().optional(),
  // The item's due time (overdue reminders). Optional for the same reason.
  dueAt: z.string().min(1).nullable().optional(),
  // The booking's start (a booking the agent made itself on a call).
  bookingStartAt: z.string().min(1).nullable().optional(),
});
export type FollowUpAlert = z.infer<typeof alert>;
export const parseFollowUpAlert = (value: unknown): FollowUpAlert => alert.parse(value);

const ACTION: Record<Exclude<FollowUpAlert["kind"], "task">, { en: string; ms: string }> = {
  message: { en: "took a message", ms: "menerima mesej" },
  booking: { en: "recorded a booking request", ms: "merekodkan permintaan tempahan" },
  handoff: { en: "asked for a staff member", ms: "meminta kakitangan" },
};
const FROM: Record<Exclude<FollowUpAlert["source"], "manual" | "workflow">, { en: string; ms: string }> = {
  call: { en: "from a phone call", ms: "daripada panggilan telefon" },
  whatsapp: { en: "on WhatsApp", ms: "di WhatsApp" },
};

// "22 Nov 2026, 10:42" in Kuala Lumpur (UTC+8, no daylight saving).
function when(createdAt: string, lang: "en" | "ms") {
  const ms = Date.parse(createdAt);
  if (!Number.isFinite(ms)) throw Error("INVALID_TIME");
  const iso = new Date(ms + 8 * 3600_000).toISOString();
  return `${noticeDay(iso.slice(0, 10), lang)}, ${iso.slice(11, 16)}`;
}

// The first line: what happened, where, when. A manual item was added by a
// person, not the agent (follow-up extras design, E1).
function opening(a: FollowUpAlert, lang: "en" | "ms") {
  const at = when(a.createdAt, lang);
  // A task from a callback workflow (outbound design, section 7).
  if (a.source === "workflow")
    return lang === "en"
      ? `A callback workflow added a follow-up at ${at}.`
      : `Aliran panggilan balik menambah satu susulan pada ${at}.`;
  if (a.source === "manual" || a.kind === "task")
    return lang === "en"
      ? `A team member added a follow-up at ${at}.`
      : `Ahli pasukan menambah satu susulan pada ${at}.`;
  return lang === "en"
    ? `The JomCall agent ${ACTION[a.kind].en} ${FROM[a.source].en} at ${at}.`
    : `Ejen JomCall ${ACTION[a.kind].ms} ${FROM[a.source].ms} pada ${at}.`;
}

export function followUpAlertMail(a: FollowUpAlert, appBase: string) {
  const link = `${appBase.replace(/\/+$/, "")}/app/follow-ups?item=${a.followUpId}${a.orgId ? `&workspace=${a.orgId}` : ""}`;
  // A booking the agent made itself on a phone call (owner decision
  // 2026-12-03): the booking's time, never who booked or what for.
  if (a.reason === "agent_booked") {
    if (!a.bookingStartAt) throw Error("BOOKING_TIME_MISSING");
    return {
      subject: "The agent booked an appointment / Ejen telah menempah temu janji",
      text: [
        "The agent booked an appointment from a phone call.",
        `Appointment: ${when(a.bookingStartAt, "en")} (Kuala Lumpur time).`,
        `Open: ${link}`,
        "",
        "Ejen telah menempah temu janji daripada panggilan telefon.",
        `Temu janji: ${when(a.bookingStartAt, "ms")} (waktu Kuala Lumpur).`,
        `Buka: ${link}`,
      ].join("\n"),
    };
  }
  const assigned = a.reason === "assigned";
  const overdue = a.reason === "overdue";
  if (overdue && !a.dueAt) throw Error("DUE_TIME_MISSING");
  const subject = overdue
    ? "A follow-up is overdue / Satu susulan sudah lewat"
    : assigned
      ? "A follow-up was assigned to you / Satu susulan diberikan kepada anda"
      : "New follow-up in JomCall / Susulan baharu dalam JomCall";
  return {
    subject,
    text: [
      opening(a, "en"),
      ...(assigned ? ["It has been assigned to you."] : []),
      ...(overdue ? [`It was due at ${when(a.dueAt!, "en")} and is still open.`] : []),
      `Open: ${link}`,
      "",
      opening(a, "ms"),
      ...(assigned ? ["Susulan ini diberikan kepada anda."] : []),
      ...(overdue ? [`Tarikh akhirnya ${when(a.dueAt!, "ms")} dan ia masih terbuka.`] : []),
      `Buka: ${link}`,
    ].join("\n"),
  };
}
