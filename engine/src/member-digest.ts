import { z } from "zod";
import { noticeDay } from "./billing-notice.ts";

// The morning summary and the weekly report (follow-up extras design, E3
// and E5). Figures only: nothing an item, a call or a chat says, no name,
// no number, no organization name. English, then Bahasa Melayu. The
// database reads the figures when the email is about to be sent
// (app_private.member_digest_payload).
const count = z.number().int().min(0);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const base = {
  operationId: z.string().min(1),
  email: z.string().min(1),
  period: day,
  orgId: z.string().uuid(),
};
const digest = z.discriminatedUnion("kind", [
  z.object({
    ...base,
    kind: z.literal("morning"),
    counts: z.object({ open: count, mine: count, overdue: count, newToday: count }),
  }),
  z.object({
    ...base,
    kind: z.literal("weekly"),
    counts: z.object({
      callsAnswered: count,
      afterHours: count,
      chatsAnswered: count,
      bookingRequests: count,
      messages: count,
      handoffs: count,
      openNow: count,
    }),
  }),
]);
export type MemberDigest = z.infer<typeof digest>;
export const parseMemberDigest = (value: unknown): MemberDigest => digest.parse(value);

// period - n days, as YYYY-MM-DD (UTC arithmetic on a date only).
function minusDays(period: string, n: number) {
  const t = Date.parse(`${period}T00:00:00Z`) - n * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export function memberDigestMail(d: MemberDigest, appBase: string) {
  const root = appBase.replace(/\/+$/, "");
  const ws = `workspace=${d.orgId}`;
  const settings = `${root}/app/settings?${ws}#notifications`;
  if (d.kind === "morning") {
    const c = d.counts;
    const link = `${root}/app/follow-ups?${ws}`;
    return {
      subject: "Your JomCall follow-ups today / Susulan JomCall anda hari ini",
      text: [
        `Good morning. Your JomCall follow-ups on ${noticeDay(d.period, "en")}:`,
        `- Open: ${c.open}`,
        `- Assigned to you: ${c.mine}`,
        `- Overdue: ${c.overdue}`,
        `- New in the last 24 hours: ${c.newToday}`,
        `Open: ${link}`,
        `You get this email because you switched on the morning summary. Change it in Settings, Email notifications: ${settings}`,
        "",
        `Selamat pagi. Susulan JomCall anda pada ${noticeDay(d.period, "ms")}:`,
        `- Terbuka: ${c.open}`,
        `- Diberikan kepada anda: ${c.mine}`,
        `- Lewat: ${c.overdue}`,
        `- Baharu dalam 24 jam lalu: ${c.newToday}`,
        `Buka: ${link}`,
        `Anda menerima e-mel ini kerana anda menghidupkan ringkasan pagi. Ubah di Tetapan, Pemberitahuan e-mel: ${settings}`,
      ].join("\n"),
    };
  }
  const c = d.counts;
  const from = minusDays(d.period, 7);
  const to = minusDays(d.period, 1);
  const range = {
    en: `${noticeDay(from, "en")} to ${noticeDay(to, "en")}`,
    ms: `${noticeDay(from, "ms")} hingga ${noticeDay(to, "ms")}`,
  };
  const home = `${root}/app?${ws}`;
  const numbers = `${root}/app/phone-numbers?${ws}`;
  const quiet = c.callsAnswered === 0 && c.chatsAnswered === 0;
  return {
    subject:
      `Your JomCall week: ${plural(c.callsAnswered, "call", "calls")} answered, ${plural(c.bookingRequests, "booking request", "booking requests")}` +
      ` / Minggu JomCall anda: ${c.callsAnswered} panggilan dijawab, ${c.bookingRequests} permintaan tempahan`,
    text: [
      `Your JomCall week, ${range.en} (Kuala Lumpur time):`,
      `- Calls answered: ${c.callsAnswered} (${c.afterHours} after hours)`,
      `- WhatsApp chats answered: ${c.chatsAnswered}`,
      `- Booking requests: ${c.bookingRequests}`,
      `- Messages taken: ${c.messages}`,
      `- Requests for staff: ${c.handoffs}`,
      `Follow-ups still open now: ${c.openNow}`,
      ...(quiet
        ? [`No calls or chats were answered this week. If you expected some, check that your number forwards to JomCall: ${numbers}`]
        : []),
      `Open JomCall: ${home}`,
      `To stop this weekly email, switch it off in Settings, Email notifications: ${settings}`,
      "",
      `Minggu JomCall anda, ${range.ms} (waktu Kuala Lumpur):`,
      `- Panggilan dijawab: ${c.callsAnswered} (${c.afterHours} di luar waktu operasi)`,
      `- Sembang WhatsApp dijawab: ${c.chatsAnswered}`,
      `- Permintaan tempahan: ${c.bookingRequests}`,
      `- Mesej diterima: ${c.messages}`,
      `- Permintaan untuk kakitangan: ${c.handoffs}`,
      `Susulan yang masih terbuka: ${c.openNow}`,
      ...(quiet
        ? [`Tiada panggilan atau sembang dijawab minggu ini. Jika anda menjangkakannya, pastikan nombor anda dimajukan ke JomCall: ${numbers}`]
        : []),
      `Buka JomCall: ${home}`,
      `Untuk menghentikan e-mel mingguan ini, matikannya di Tetapan, Pemberitahuan e-mel: ${settings}`,
    ].join("\n"),
  };
}
