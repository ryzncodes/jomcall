// Words and small rules for the Callbacks screen (outbound design, section
// 7). Framework-free so node:test can reach it.
import type {
  WorkflowDraft,
  WorkflowRun,
  WorkflowStep,
  WorkflowTemplate,
  WorkflowTrigger,
} from "../../../packages/contracts/src/workflow";

export type Pair = [string, string];

export const TRIGGER_WORDS: Record<WorkflowTrigger, Pair> = {
  missed_call: ["After a missed call", "Selepas panggilan terlepas"],
  open_item: ["When a follow-up stays open", "Apabila susulan masih terbuka"],
};

export const STEP_WORDS: Record<WorkflowStep["kind"], Pair> = {
  wait: ["Wait", "Tunggu"],
  template: ["WhatsApp template", "Templat WhatsApp"],
  task: ["Task for staff", "Tugasan untuk kakitangan"],
};

export const RUN_STATE_WORDS: Record<WorkflowRun["state"], Pair> = {
  active: ["Running", "Sedang berjalan"],
  done: ["Finished", "Selesai"],
  stopped: ["Stopped", "Dihentikan"],
};

// Why a run stopped or a step was skipped. Unknown codes show as they came.
const REASONS: Record<string, Pair> = {
  WORKFLOW_OFF: ["the workflow was switched off", "aliran kerja dimatikan"],
  REACHED: ["a later call was answered", "panggilan kemudian telah dijawab"],
  ITEM_CLOSED: ["the follow-up was closed", "susulan telah ditutup"],
  CUSTOMER_REPLIED: ["the customer wrote in on WhatsApp", "pelanggan menghantar mesej di WhatsApp"],
  DO_NOT_CONTACT: ["the contact is marked do not contact", "kenalan ditanda jangan hubungi"],
  CONTACT_UNAVAILABLE: ["the contact is being deleted", "kenalan sedang dipadam"],
  CONSENT_REQUIRED: ["no recorded WhatsApp consent", "tiada persetujuan WhatsApp yang direkodkan"],
  NO_CONTACT: ["the caller is not a contact", "pemanggil bukan kenalan"],
  NO_PHONE: ["the contact has no phone number", "kenalan tiada nombor telefon"],
  CHANNEL_NOT_CONNECTED: ["WhatsApp is not connected", "WhatsApp tidak disambungkan"],
  TEMPLATE_NOT_APPROVED: ["the template is not approved", "templat belum diluluskan"],
  TEMPLATE_UNUSABLE: ["the template cannot be used", "templat tidak boleh digunakan"],
  NO_WHATSAPP_ENTITLEMENT: ["the plan has no WhatsApp agent", "pelan tiada ejen WhatsApp"],
  WALLET_UNFUNDED: ["the wallet is empty", "dompet kosong"],
  WALLET_EXHAUSTED: ["the wallet is empty", "dompet kosong"],
  NO_PHONE_ENTITLEMENT: ["the plan has no phone number", "pelan tiada nombor telefon"],
  BILLING_CHECK_FAILED: ["the billing check failed", "semakan bil gagal"],
  CONTACT_MISMATCH: ["the WhatsApp chat belongs to another contact", "sembang WhatsApp milik kenalan lain"],
};
export function reasonWords(code: string): Pair {
  return REASONS[code] ?? [code, code];
}

// Wait lengths offered on the screen; the server takes 5 to 2880 minutes.
export const WAIT_CHOICES: { minutes: number; label: Pair }[] = [
  { minutes: 15, label: ["15 minutes", "15 minit"] },
  { minutes: 30, label: ["30 minutes", "30 minit"] },
  { minutes: 60, label: ["1 hour", "1 jam"] },
  { minutes: 120, label: ["2 hours", "2 jam"] },
  { minutes: 240, label: ["4 hours", "4 jam"] },
  { minutes: 1440, label: ["1 day", "1 hari"] },
  { minutes: 2880, label: ["2 days", "2 hari"] },
];
export function waitWords(minutes: number): Pair {
  const known = WAIT_CHOICES.find((c) => c.minutes === minutes);
  if (known) return known.label;
  return minutes % 60 === 0
    ? [`${minutes / 60} hours`, `${minutes / 60} jam`]
    : [`${minutes} minutes`, `${minutes} minit`];
}

export const HOUR_CHOICES = [1, 2, 4, 8, 24, 48, 72];

// A new workflow's first draft, so the editor never opens empty.
export function starterDraft(trigger: WorkflowTrigger, words: (en: string, ms: string) => string): WorkflowDraft {
  return trigger === "missed_call"
    ? { hours: null, steps: [{ kind: "wait", minutes: 15 }, { kind: "task", text: words("Call this caller back.", "Telefon semula pemanggil ini.") }] }
    : { hours: 4, steps: [{ kind: "task", text: words("Follow up this request.", "Susuli permintaan ini.") }] };
}

// What is wrong with a draft before it is sent, as words; null when it can
// be published. The server checks again.
export function draftProblem(d: WorkflowDraft, trigger: WorkflowTrigger, templates: WorkflowTemplate[]): Pair | null {
  if (trigger === "open_item" && (d.hours === null || d.hours < 1 || d.hours > 72))
    return ["Choose how many hours an item stays open first.", "Pilih berapa jam susulan terbuka dahulu."];
  if (d.steps.length === 0) return ["Add at least one step.", "Tambah sekurang-kurangnya satu langkah."];
  if (d.steps.length > 6) return ["A workflow has at most 6 steps.", "Aliran kerja ada paling banyak 6 langkah."];
  if (!d.steps.some((s) => s.kind !== "wait"))
    return ["Add a WhatsApp template or a task: waits alone do nothing.", "Tambah templat WhatsApp atau tugasan: tunggu sahaja tidak membuat apa-apa."];
  for (const s of d.steps) {
    if (s.kind === "task" && !s.text.trim()) return ["Write the task for staff.", "Tulis tugasan untuk kakitangan."];
    if (s.kind === "template" && !templates.some((t) => t.id === s.templateId))
      return ["Choose a WhatsApp template.", "Pilih templat WhatsApp."];
  }
  return null;
}

export function moveStep(steps: WorkflowStep[], from: number, by: -1 | 1): WorkflowStep[] {
  const to = from + by;
  if (to < 0 || to >= steps.length) return steps;
  const next = steps.slice();
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}
