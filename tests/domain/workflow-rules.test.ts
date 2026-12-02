import { test } from "node:test";
import assert from "node:assert/strict";
import {
  draftProblem,
  moveStep,
  reasonWords,
  starterDraft,
  waitWords,
} from "../../web/lib/core/workflow-rules.ts";

const en = (e: string) => e;
const tpl = { id: "00000000-0000-4000-8000-000000000001", name: "t", language: "ms", category: "utility" as const, status: "approved" };

test("starter drafts pass their own checks", () => {
  assert.equal(draftProblem(starterDraft("missed_call", en), "missed_call", []), null);
  assert.equal(draftProblem(starterDraft("open_item", en), "open_item", []), null);
});

test("draft problems: hours, empty, waits only, blank task, missing template", () => {
  assert.ok(draftProblem({ hours: null, steps: [{ kind: "task", text: "x" }] }, "open_item", []));
  assert.ok(draftProblem({ hours: null, steps: [] }, "missed_call", []));
  assert.ok(draftProblem({ hours: null, steps: [{ kind: "wait", minutes: 15 }] }, "missed_call", []));
  assert.ok(draftProblem({ hours: null, steps: [{ kind: "task", text: "  " }] }, "missed_call", []));
  assert.ok(draftProblem({ hours: null, steps: [{ kind: "template", templateId: tpl.id }] }, "missed_call", []));
  assert.equal(draftProblem({ hours: null, steps: [{ kind: "template", templateId: tpl.id }] }, "missed_call", [tpl]), null);
});

test("moveStep stays in bounds", () => {
  const steps = [{ kind: "wait" as const, minutes: 15 }, { kind: "task" as const, text: "a" }];
  assert.deepEqual(moveStep(steps, 0, 1), [steps[1], steps[0]]);
  assert.equal(moveStep(steps, 0, -1), steps);
  assert.equal(moveStep(steps, 1, 1), steps);
});

test("words for waits and reasons, unknown codes as they came", () => {
  assert.deepEqual(waitWords(60), ["1 hour", "1 jam"]);
  assert.deepEqual(waitWords(180), ["3 hours", "3 jam"]);
  assert.deepEqual(waitWords(45), ["45 minutes", "45 minit"]);
  assert.equal(reasonWords("CONSENT_REQUIRED")[0], "no recorded WhatsApp consent");
  assert.deepEqual(reasonWords("SOMETHING_NEW"), ["SOMETHING_NEW", "SOMETHING_NEW"]);
});
