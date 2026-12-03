import { z } from "zod";
import { uuid } from "./index.ts";

// Callback workflows, phase 1 (outbound design, section 7). The database
// checks a definition again when it is published.
export const workflowTrigger = z.enum(["missed_call", "open_item"]);
export const workflowStep = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("wait"), minutes: z.number().int().min(5).max(2880) }).strict(),
  z.object({ kind: z.literal("template"), templateId: uuid }).strict(),
  z.object({ kind: z.literal("task"), text: z.string().trim().min(1).max(200) }).strict(),
]);
export const workflowDraft = z
  .object({
    hours: z.number().int().min(1).max(72).nullable(),
    steps: z.array(workflowStep).max(6),
  })
  .strict();
const name = z.string().trim().min(1).max(80);
const revision = z.number().int().positive();

export const workflowCreate = z
  .object({ name, trigger: workflowTrigger, draft: workflowDraft })
  .strict();
export const workflowSave = z
  .object({ id: uuid, name, draft: workflowDraft, expectedRevision: revision })
  .strict();
export const workflowPublish = z
  .object({ id: uuid, expectedRevision: revision })
  .strict();
export const workflowEnable = z
  .object({ id: uuid, enabled: z.boolean(), expectedRevision: revision })
  .strict();
export const workflowRead = z.object({ id: uuid }).strict();

export type WorkflowStep = z.infer<typeof workflowStep>;
export type WorkflowDraft = z.infer<typeof workflowDraft>;
export type WorkflowTrigger = z.infer<typeof workflowTrigger>;

export type WorkflowSummary = {
  id: string;
  name: string;
  trigger: WorkflowTrigger;
  enabled: boolean;
  revision: number;
  published: { number: number; publishedAt: string } | null;
  activeRuns: number;
  draftChanged: boolean;
};
// A template a workflow may use: this workspace's, with no variables.
export type WorkflowTemplate = {
  id: string;
  name: string;
  language: string;
  category: "utility" | "marketing";
  status: string;
};
export type WorkflowList = {
  items: WorkflowSummary[];
  // Whether the workspace has a connected WhatsApp number; without one the
  // template step cannot be added (owner decision Q6).
  whatsappConnected: boolean;
  templates: WorkflowTemplate[];
};
export type WorkflowRunStep = {
  index: number;
  kind: "wait" | "template" | "task";
  outcome: "done" | "skipped";
  reason: string | null;
  at: string;
  followUpId: string | null;
};
export type WorkflowRun = {
  id: string;
  state: "active" | "done" | "stopped";
  stopReason: string | null;
  revisionNumber: number;
  startedAt: string;
  finishedAt: string | null;
  nextAt: string | null;
  contact: { id: string; name: string } | null;
  callId: string | null;
  followUpId: string | null;
  steps: WorkflowRunStep[];
};
export type WorkflowDetail = WorkflowSummary & {
  draft: WorkflowDraft;
  publishedDefinition: WorkflowDraft | null;
  runs: WorkflowRun[];
};
