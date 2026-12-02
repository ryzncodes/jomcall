// Rules by business type (2026-12-03). Packs are about what a call is for;
// these are about the sector: what an agent for that kind of business must
// never say, and what it offers instead. They behave like a pack's default
// rules: listed on the agent page with a switch and editable wording,
// overrides stored in app.knowledge_rule under pack_id `type-<type id>`, and
// frozen into each published version. Design:
// docs/superpowers/specs/2026-12-03-business-type-rules-design.md
// Wording is the builder's draft for the owner's review.
// Types with no entry have no overlay.
import { z } from "zod";
import { businessTypes, typeIdForSaved } from "../setup/business-types.ts";
import { ruleKinds } from "./index.ts";

const bilingual = z
  .object({ en: z.string().min(1).max(600), ms: z.string().min(1).max(600) })
  .strict();
const ruleSet = z
  .object({
    type: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/),
    rules: z
      .array(
        z
          .object({
            id: z.string().regex(/^[a-z][a-z0-9-]{1,60}$/),
            kind: z.enum(ruleKinds),
            text: bilingual,
          })
          .strict(),
      )
      .min(1)
      .max(4),
  })
  .strict()
  .superRefine((s, ctx) => {
    if (new Set(s.rules.map((r) => r.id)).size !== s.rules.length)
      ctx.addIssue({ code: "custom", message: "duplicate rule id" });
    if (!businessTypes.some((t) => t.id === s.type) || s.type === "other")
      ctx.addIssue({ code: "custom", message: `unknown type ${s.type}` });
  });
export type TypeRuleSet = z.infer<typeof ruleSet> & { packId: string };

// Only rules the type's main pack (and every-business) does not already say:
// the packs cover most sector rules (clinical, legal and outcome advice,
// allergens, halal, access codes, stock and fit), so most types need none.
const raw: z.input<typeof ruleSet>[] = [
  {
    type: "clinic",
    rules: [
      {
        id: "panel-from-facts",
        kind: "never",
        text: {
          en: "Never say a panel company, insurer or government scheme is accepted unless a fact lists it. Otherwise say staff will confirm.",
          ms: "Jangan kata syarikat panel, insurans atau skim kerajaan diterima kecuali ada fakta yang menyenaraikannya. Jika tiada, kata staf akan sahkan.",
        },
      },
    ],
  },
  {
    type: "aircond-contractor",
    rules: [
      {
        id: "no-remote-diagnosis",
        kind: "never",
        text: {
          en: "Never say what is wrong with a unit or appliance (gas, compressor, board, leak) from a description. Offer a check visit or take a message.",
          ms: "Jangan kata apa yang rosak pada unit atau peralatan (gas, kompresor, papan litar, bocor) berdasarkan penerangan. Tawarkan lawatan pemeriksaan atau ambil mesej.",
        },
      },
    ],
  },
  {
    type: "bakery-catering",
    rules: [
      {
        id: "design-not-promised",
        kind: "never",
        text: {
          en: "Never promise a cake or decoration will look exactly like a picture. Say staff confirm what they can make after seeing it.",
          ms: "Jangan janji kek atau hiasan akan kelihatan sama seperti gambar. Kata staf akan sahkan apa yang boleh dibuat selepas melihatnya.",
        },
      },
    ],
  },
  {
    type: "restaurant",
    rules: [
      {
        id: "no-allergen-promise",
        kind: "never",
        text: {
          en: "Repeat only the kitchen's own allergen statement. Never say a dish is free of an allergen or safe for an allergy; offer to have staff check with the kitchen.",
          ms: "Ulang kenyataan alergen dapur sahaja. Jangan kata sesuatu hidangan bebas alergen atau selamat untuk alahan; tawar supaya staf semak dengan dapur.",
        },
      },
    ],
  },
  {
    type: "car-workshop",
    rules: [
      {
        id: "no-remote-diagnosis",
        kind: "never",
        text: {
          en: "Never say what is wrong with a car or give a repair price as final from a description. Give listed prices as a guide and offer an inspection.",
          ms: "Jangan kata apa yang rosak pada kereta atau beri harga baiki sebagai muktamad berdasarkan penerangan. Beri harga dalam senarai sebagai panduan dan tawar pemeriksaan.",
        },
      },
      {
        id: "unsafe-to-drive",
        kind: "always",
        text: {
          en: "If the caller mentions brakes failing, smoke, or fuel or coolant leaking, tell them not to drive the car and offer a message for towing help.",
          ms: "Jika pemanggil sebut brek tidak berfungsi, asap, atau minyak atau air radiator bocor, suruh mereka jangan pandu kereta itu dan tawar mesej untuk bantuan tunda.",
        },
      },
    ],
  },
  {
    type: "laundry-repair",
    rules: [
      {
        id: "no-remote-diagnosis",
        kind: "never",
        text: {
          en: "Never say what is wrong with an item, or whether it can be repaired or a stain removed, from a description. Offer to have staff check it in the shop.",
          ms: "Jangan kata apa yang rosak pada barang, atau sama ada ia boleh dibaiki atau kotoran boleh dibuang, berdasarkan penerangan. Tawar supaya staf periksa di kedai.",
        },
      },
    ],
  },
];

export const typeRuleSets: readonly TypeRuleSet[] = Object.freeze(
  raw.map((s) => {
    const parsed = ruleSet.parse(s);
    return { ...parsed, packId: "type-" + parsed.type };
  }),
);

export function typeRuleSet(typeId: string | undefined): TypeRuleSet | undefined {
  return typeRuleSets.find((s) => s.type === typeId);
}
export function typeRuleSetByPackId(packId: string): TypeRuleSet | undefined {
  return typeRuleSets.find((s) => s.packId === packId);
}
// The overlay for the business type text stored on the organization.
export function typeRulesForBusiness(saved: string | null | undefined): TypeRuleSet | undefined {
  return typeRuleSet(typeIdForSaved(saved));
}
