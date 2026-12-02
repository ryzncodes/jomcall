import { test } from "node:test";
import assert from "node:assert/strict";
import { businessTypes } from "../../packages/domain/src/setup/business-types.ts";
import {
  typeRuleSet,
  typeRuleSets,
  typeRulesForBusiness,
} from "../../packages/domain/src/packs/type-rules.ts";
import { resolveRules } from "../../packages/domain/src/knowledge/snapshot.ts";

test("overlays validate, fit the pack id check, and never repeat a rule id of their main pack", async () => {
  const { packById } = await import("../../packages/domain/src/packs/index.ts");
  assert.equal(typeRuleSet("other"), undefined);
  for (const set of typeRuleSets) {
    const type = businessTypes.find((t) => t.id === set.type)!;
    assert.ok(type, set.type);
    assert.match(set.packId, /^[a-z][a-z0-9-]{1,40}$/);
    assert.ok(set.rules.length >= 1 && set.rules.length <= 4);
    const taken = new Set([...packById(type.pack)!.rules, ...packById("every-business")!.rules].map((r) => r.id));
    for (const r of set.rules) {
      assert.ok(r.text.en.trim() && r.text.ms.trim());
      assert.ok(!taken.has(r.id), `${set.type}.${r.id}`);
    }
  }
});

test("the stored English label picks the type; free text and empty pick none", () => {
  assert.equal(typeRulesForBusiness("Clinic or dental clinic")?.packId, "type-clinic");
  assert.equal(typeRulesForBusiness("Kedai payung"), undefined);
  assert.equal(typeRulesForBusiness(""), undefined);
  assert.equal(typeRulesForBusiness(null), undefined);
});

test("type rules follow pack rules, obey overrides, and need an agent with packs", () => {
  const set = typeRuleSet("car-workshop")!;
  const base = resolveRules(["status-check"], []);
  const withType = resolveRules(["status-check"], [], set);
  assert.deepEqual(withType.slice(0, base.length), base);
  assert.deepEqual(
    withType.slice(base.length).map((r) => [r.packId, r.ruleId, r.text]),
    set.rules.map((r) => ["type-car-workshop", r.id, r.text.en]),
  );
  const [first, second] = set.rules;
  const rows = [
    { kind: first.kind, text: "x", pack_id: "type-car-workshop", pack_rule_id: first.id, enabled: false },
    { kind: second.kind, text: "Edited.", pack_id: "type-car-workshop", pack_rule_id: second.id, enabled: true },
    { kind: "never" as const, text: "Owner rule.", pack_id: null, pack_rule_id: null, enabled: true },
  ];
  const resolved = resolveRules(["status-check"], rows, set);
  assert.ok(!resolved.some((r) => r.ruleId === first.id && r.packId === "type-car-workshop"));
  assert.equal(resolved.find((r) => r.ruleId === second.id)?.text, "Edited.");
  assert.equal(resolved.at(-1)?.text, "Owner rule.");
  // An agent with no packs (made before the knowledge core) is unchanged.
  assert.deepEqual(resolveRules([], [], set), resolveRules([], []));
});
