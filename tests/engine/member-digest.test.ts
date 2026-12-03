import { test } from "node:test";
import assert from "node:assert/strict";
import { memberDigestMail, parseMemberDigest } from "../../engine/src/member-digest.ts";
import { followUpAlertMail, parseFollowUpAlert } from "../../engine/src/follow-up-alert.ts";

// The morning summary, the weekly report and the new follow-up alert
// wording (follow-up extras design, sections 6). Pure.
const base = "https://app.example.invalid/";
const org = "99999999-8888-4777-8666-555555555555";
const id = "11111111-2222-4333-8444-555555555555";

test("morning summary reads exactly as fixed, English then BM", () => {
  const m = memberDigestMail(
    parseMemberDigest({ operationId: "o", email: "a@b.test", kind: "morning", period: "2026-12-07", orgId: org, counts: { open: 5, mine: 2, overdue: 1, newToday: 3 } }),
    base,
  );
  assert.equal(m.subject, "Your JomCall follow-ups today / Susulan JomCall anda hari ini");
  const settings = `https://app.example.invalid/app/settings?workspace=${org}#notifications`;
  const link = `https://app.example.invalid/app/follow-ups?workspace=${org}`;
  assert.equal(
    m.text,
    [
      "Good morning. Your JomCall follow-ups on 7 Dec 2026:",
      "- Open: 5",
      "- Assigned to you: 2",
      "- Overdue: 1",
      "- New in the last 24 hours: 3",
      `Open: ${link}`,
      `You get this email because you switched on the morning summary. Change it in Settings, Email notifications: ${settings}`,
      "",
      "Selamat pagi. Susulan JomCall anda pada 7 Dis 2026:",
      "- Terbuka: 5",
      "- Diberikan kepada anda: 2",
      "- Lewat: 1",
      "- Baharu dalam 24 jam lalu: 3",
      `Buka: ${link}`,
      `Anda menerima e-mel ini kerana anda menghidupkan ringkasan pagi. Ubah di Tetapan, Pemberitahuan e-mel: ${settings}`,
    ].join("\n"),
  );
});

const week = (counts: Partial<Record<string, number>>) =>
  memberDigestMail(
    parseMemberDigest({
      operationId: "o",
      email: "a@b.test",
      kind: "weekly",
      period: "2026-12-07",
      orgId: org,
      counts: { callsAnswered: 0, afterHours: 0, chatsAnswered: 0, bookingRequests: 0, messages: 0, handoffs: 0, openNow: 0, ...counts },
    }),
    base,
  );

test("weekly report: the week before the Monday, both languages, headline in the subject", () => {
  const m = week({ callsAnswered: 12, afterHours: 3, chatsAnswered: 4, bookingRequests: 3, messages: 2, handoffs: 1, openNow: 2 });
  assert.equal(m.subject, "Your JomCall week: 12 calls answered, 3 booking requests / Minggu JomCall anda: 12 panggilan dijawab, 3 permintaan tempahan");
  assert.match(m.text, /^Your JomCall week, 30 Nov 2026 to 6 Dec 2026 \(Kuala Lumpur time\):\n- Calls answered: 12 \(3 after hours\)\n/);
  assert.match(m.text, /\nMinggu JomCall anda, 30 Nov 2026 hingga 6 Dis 2026 \(waktu Kuala Lumpur\):\n- Panggilan dijawab: 12 \(3 di luar waktu operasi\)\n/);
  assert.ok(m.text.includes(`Open JomCall: https://app.example.invalid/app?workspace=${org}`));
  assert.ok(m.text.includes("To stop this weekly email, switch it off in Settings, Email notifications:"));
  assert.ok(!m.text.includes("No calls or chats"));
  // Singular forms in English.
  assert.equal(week({ callsAnswered: 1, bookingRequests: 1 }).subject.split(" / ")[0], "Your JomCall week: 1 call answered, 1 booking request");
});

test("a quiet week says to check call forwarding", () => {
  const m = week({});
  assert.ok(m.text.includes(`check that your number forwards to JomCall: https://app.example.invalid/app/phone-numbers?workspace=${org}`));
  assert.ok(m.text.includes("pastikan nombor anda dimajukan ke JomCall"));
  // A week with chats only is not quiet.
  assert.ok(!week({ chatsAnswered: 1 }).text.includes("No calls or chats"));
});

test("a malformed digest is refused", () => {
  assert.throws(() => parseMemberDigest({ kind: "weekly", counts: {} }));
  assert.throws(() => parseMemberDigest({ operationId: "o", email: "a", kind: "morning", period: "7 Dec", orgId: org, counts: { open: 1, mine: 0, overdue: 0, newToday: 0 } }));
  assert.throws(() => parseMemberDigest({ operationId: "o", email: "a", kind: "morning", period: "2026-12-07", orgId: org, counts: { open: -1, mine: 0, overdue: 0, newToday: 0 } }));
});

test("manual items and overdue reminders", () => {
  const mk = (extra: Record<string, unknown>) =>
    followUpAlertMail(
      parseFollowUpAlert({ operationId: "o", email: "a@b.test", reason: "assigned", kind: "task", source: "manual", createdAt: "2026-11-22T02:42:00Z", followUpId: id, ...extra }),
      base,
    );
  const assigned = mk({});
  assert.equal(assigned.subject, "A follow-up was assigned to you / Satu susulan diberikan kepada anda");
  assert.equal(
    assigned.text,
    [
      "A team member added a follow-up at 22 Nov 2026, 10:42.",
      "It has been assigned to you.",
      `Open: https://app.example.invalid/app/follow-ups?item=${id}`,
      "",
      "Ahli pasukan menambah satu susulan pada 22 Nov 2026, 10:42.",
      "Susulan ini diberikan kepada anda.",
      `Buka: https://app.example.invalid/app/follow-ups?item=${id}`,
    ].join("\n"),
  );
  const overdue = mk({ reason: "overdue", kind: "message", source: "call", dueAt: "2026-11-23T15:59:00Z" });
  assert.equal(overdue.subject, "A follow-up is overdue / Satu susulan sudah lewat");
  assert.ok(overdue.text.startsWith("The JomCall agent took a message from a phone call at 22 Nov 2026, 10:42.\nIt was due at 23 Nov 2026, 23:59 and is still open.\n"));
  assert.ok(overdue.text.includes("Tarikh akhirnya 23 Nov 2026, 23:59 dan ia masih terbuka."));
  assert.throws(() => mk({ reason: "overdue" }), /DUE_TIME_MISSING/);
});
