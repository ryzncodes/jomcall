# Rules by business type (design, 2026-12-03)

Backlog group A, item 5. Knowledge core design §12: "Sector rule overlays chosen by business type. `organization.business_type` is shown to the agent, but nothing else uses it yet."

## 1. Why

Guided setup asks the business type and switches on that type's main pack. Packs are about the kind of call (appointment, order, quote visit). Some rules depend on the sector instead: a clinic agent must never give medical advice; a law firm agent must never give legal advice or say a case will win; a tuition centre must not promise exam results; a car workshop must not diagnose a fault over the phone or quote a final repair price. Today none of this is said unless the owner writes it.

## 2. Shape (recommended)

- One small JSON file per business type that has sector rules, in `packages/domain/src/packs/types/`, validated like the packs: `{ "type": "clinic", "rules": [{ "id", "kind", "text": { "en", "ms" } }] }`. `other` has none.
- The business type comes from the stored text through `typeIdForSaved` (`setup/business-types.ts`); free text typed for "Something else" maps to `other`.
- `resolveRules` adds the type's rules after the pack rules, with `packId` `type-<id>` (the existing `pack_id` check allows it). They behave exactly like pack default rules: listed under Rules on the agent page with "Switch off" and "Edit", overrides stored in `app.knowledge_rule` with the same `pack_id`, frozen into each published version.
- Old versions keep their frozen rules, so their prompt is unchanged byte for byte. A new Publish adds the sector rules (the publish sheet lists them as "Rule added").
- Changing the business type in Settings changes which overlay is live at the next Publish.
- No migration.

## 3. Questions for the owner

1. **Wording.** I draft the rules for the eleven types (English and BM, at most four short rules each) in the pull request for your review. Or do you have sector rules you want used? (Recommended: I draft, you edit in review.)
2. **Paid gates.** The prompt of every agent that publishes again changes, so the typed and spoken 48-case gates should be re-run once (paid OpenRouter and Anthropic calls). May I run them after the build? (Recommended: yes, once each.)

## 4. Risks

- A sector rule that is too strict makes the agent refuse ordinary questions ("Can I come for a check-up?" is not medical advice). Each rule names what to refuse and what to offer instead (take a message, ask staff).
- Prompt budget: the small local model's input budget is 6000 bytes. Overlays count inside the existing rules section cap.

## 5. Build note (2026-12-03)

- **Fewer rules than planned.** Reading the nine packs showed they already say most sector rules: clinical advice, suitability and results (`appointment`), legal advice and outcomes (`case-intake`), exam results and children (`enrolment-lead`), allergens (`order`), halal and 999 (`every-business`), access codes and booking confirmation (`reservation-rental`), stock, fit and diagnosis (`stock-price`), electrical safety (`quote-visit`), status and readiness (`status-check`). Repeating them would only spend prompt budget. Overlays therefore hold only what the type's main pack does not say: clinic (panel and insurance only from facts), air-con contractor (no diagnosis from a description), bakery (a design is not promised from a picture), restaurant (allergens, since its pack is `reservation-rental`), car workshop (no diagnosis or final price; unsafe-to-drive), laundry or repair (no diagnosis from a description). Hair salon, parts shop, homestay, tuition centre and law firm have none. A test refuses an overlay rule id that repeats a rule id of its main pack or `every-business`.
- **One TypeScript file instead of JSON files**: `packages/domain/src/packs/type-rules.ts`, validated with zod at load, like the packs.
- **Only for an agent with packs.** An agent with no packs (made before the knowledge core) gets no overlay, so its prompt is unchanged even after a new Publish.
- **Restore.** A snapshot does not record which overlay was active; restore rebuilds the overrides of the overlay named by the version's frozen rules. A version with every overlay rule switched off cannot be told apart from one made before overlays, so restoring it brings them back on (known limit).
- **Screen.** Overlay rules appear under Rules with the tag "For your business type" / "Untuk jenis perniagaan anda", with the same switch and "Edit wording". The publish sheet lists them as rules added (generic rule diff).
- **Paid gates not run** (owner's question 2 not answered yet). The prompt of an agent with packs and one of the six types changes at its next Publish.
- **Wording is the builder's draft** (owner's question 1 not answered yet); edit in review.
