"use client";
// Contact fields, duplicates and merge, CSV import and export, and the
// workspace's own fields (contact fields design, 2026-12-03).
import { useState } from "react";
import { Warning, UploadSimple, DownloadSimple, Sliders } from "@phosphor-icons/react";
import { Picker } from "@/components/picker";
import type { Contact } from "../../../packages/contracts/src/core";
import {
  contactSources,
  fieldKinds,
  leadStatuses,
  MAX_IMPORT_ROWS,
  type ContactField,
  type ImportPlan,
} from "../../../packages/contracts/src/contacts";
import {
  CsvError,
  guessColumn,
  parseCsv,
  type ImportColumn,
} from "../../../packages/contracts/src/csv";
import { useAction, useCore, useResource, useWords, Notice } from "./state";
import { Field } from "./field";

type W = ReturnType<typeof useWords>;
type LeadStatus = (typeof leadStatuses)[number];
type Source = (typeof contactSources)[number];

export function leadStatusLabel(w: W, s: LeadStatus) {
  return {
    new: w("New", "Baharu"),
    follow_up: w("Follow up", "Perlu susulan"),
    booked: w("Booked", "Sudah tempah"),
    customer: w("Customer", "Pelanggan"),
    not_interested: w("Not interested", "Tidak berminat"),
  }[s];
}
export function sourceLabel(w: W, s: Source) {
  return {
    phone: w("Phone call", "Panggilan telefon"),
    whatsapp: "WhatsApp",
    walk_in: w("Walk-in", "Datang sendiri"),
    referral: w("Referral", "Rujukan"),
    social: w("Social media", "Media sosial"),
    website: w("Website", "Laman web"),
    import: w("Imported", "Diimport"),
    other: w("Other", "Lain-lain"),
  }[s];
}
function kindLabel(w: W, k: ContactField["kind"]) {
  return {
    text: w("Text", "Teks"),
    number: w("Number", "Nombor"),
    date: w("Date", "Tarikh"),
    choice: w("Choice", "Pilihan"),
    yes_no: w("Yes or no", "Ya atau tidak"),
  }[k];
}
function showValue(w: W, f: ContactField, v: string | number | boolean) {
  if (typeof v === "boolean") return v ? w("Yes", "Ya") : w("No", "Tidak");
  if (f.kind === "date" && typeof v === "string")
    return new Date(v + "T00:00:00+08:00").toLocaleDateString("en-MY", {
      timeZone: "Asia/Kuala_Lumpur",
      day: "numeric",
      month: "short",
      year: "numeric",
    });
  return String(v);
}

export function useContactFields() {
  const { client } = useCore();
  return useResource(() => client.execute("contactFields", {}), "contact-fields");
}

// --- Editing a contact's fields ---------------------------------------------

export type CrmDraft = {
  email: string;
  tags: string;
  leadStatus: LeadStatus | "";
  source: Source | "";
  custom: Record<string, string>;
};
export function crmDraft(c?: Contact): CrmDraft {
  return {
    email: c?.email ?? "",
    tags: (c?.tags ?? []).join(", "),
    leadStatus: c?.lead_status ?? "",
    source: c?.source ?? "",
    custom: Object.fromEntries(
      Object.entries(c?.custom ?? {}).map(([k, v]) => [
        k,
        typeof v === "boolean" ? (v ? "yes" : "no") : String(v),
      ]),
    ),
  };
}
// The fields part of a create or update request.
export function crmInput(d: CrmDraft, fields: ContactField[]) {
  return {
    email: d.email.trim() || null,
    tags: d.tags
      .split(/[,;]/)
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean),
    leadStatus: d.leadStatus || null,
    source: d.source || null,
    custom: Object.fromEntries(
      fields
        .filter((f) => !f.archived)
        .map((f) => {
          const v = (d.custom[f.id] ?? "").trim();
          if (!v) return [f.id, null];
          if (f.kind === "number") return [f.id, Number(v)];
          if (f.kind === "yes_no") return [f.id, v === "yes"];
          return [f.id, v];
        }),
    ),
  };
}

export function CrmFieldsEditor({
  value,
  onChange,
}: {
  value: CrmDraft;
  onChange: (d: CrmDraft) => void;
}) {
  const w = useWords(),
    fields = useContactFields();
  const set = (patch: Partial<CrmDraft>) => onChange({ ...value, ...patch });
  return (
    <>
      <Field label={w("Email (optional)", "E-mel (pilihan)")}>
        <input
          type="email"
          maxLength={254}
          value={value.email}
          onChange={(e) => set({ email: e.target.value })}
        />
      </Field>
      <div className="field-pair">
        <Field label={w("Lead status", "Status prospek")}>
          <Picker
            value={value.leadStatus}
            onChange={(v) => set({ leadStatus: v })}
            options={[
              { value: "" as const, label: w("Not set", "Belum ditetapkan") },
              ...leadStatuses.map((s) => ({ value: s, label: leadStatusLabel(w, s) })),
            ]}
          />
        </Field>
        <Field label={w("Source", "Sumber")}>
          <Picker
            value={value.source}
            onChange={(v) => set({ source: v })}
            options={[
              { value: "" as const, label: w("Not known", "Tidak diketahui") },
              ...contactSources.map((s) => ({ value: s, label: sourceLabel(w, s) })),
            ]}
          />
        </Field>
      </div>
      <Field
        label={w("Tags", "Tag")}
        hint={w(
          "Separate with commas, for example: vip, kedai",
          "Pisahkan dengan koma, contohnya: vip, kedai",
        )}
      >
        <input
          value={value.tags}
          maxLength={700}
          onChange={(e) => set({ tags: e.target.value })}
        />
      </Field>
      {fields.data
        ?.filter((f) => !f.archived)
        .map((f) => {
          const v = value.custom[f.id] ?? "";
          const put = (x: string) => set({ custom: { ...value.custom, [f.id]: x } });
          return (
            <Field key={f.id} label={f.label}>
              {f.kind === "choice" || f.kind === "yes_no" ? (
                <Picker
                  value={v}
                  onChange={put}
                  options={[
                    { value: "", label: w("Not set", "Belum ditetapkan") },
                    ...(f.kind === "choice"
                      ? f.options.map((o) => ({ value: o, label: o }))
                      : [
                          { value: "yes", label: w("Yes", "Ya") },
                          { value: "no", label: w("No", "Tidak") },
                        ]),
                  ]}
                />
              ) : (
                <input
                  type={f.kind === "number" ? "number" : f.kind === "date" ? "date" : "text"}
                  step={f.kind === "number" ? "any" : undefined}
                  inputMode={f.kind === "number" ? "decimal" : undefined}
                  maxLength={500}
                  value={v}
                  onChange={(e) => put(e.target.value)}
                />
              )}
            </Field>
          );
        })}
    </>
  );
}

// --- Showing a contact's fields ---------------------------------------------

export function ContactFacts({ contact: c }: { contact: Contact }) {
  const w = useWords(),
    fields = useContactFields();
  const custom = (fields.data ?? []).filter((f) => c.custom?.[f.id] !== undefined);
  if (!c.email && !c.lead_status && !c.source && !c.tags?.length && !custom.length)
    return null;
  return (
    <section className="crm-facts" aria-label={w("Details", "Butiran")}>
      {(c.lead_status || c.tags?.length) ? (
        <p className="crm-chips">
          {c.lead_status && (
            <span className="crm-chip crm-chip-status">
              {leadStatusLabel(w, c.lead_status)}
            </span>
          )}
          {c.tags?.map((t) => (
            <span className="crm-chip" key={t}>
              {t}
            </span>
          ))}
        </p>
      ) : null}
      <dl>
        {c.email && (
          <>
            <dt>{w("Email", "E-mel")}</dt>
            <dd>
              <a href={"mailto:" + c.email}>{c.email}</a>
            </dd>
          </>
        )}
        {c.source && (
          <>
            <dt>{w("Source", "Sumber")}</dt>
            <dd>{sourceLabel(w, c.source)}</dd>
          </>
        )}
        {custom.map((f) => (
          <div key={f.id} className="crm-fact">
            <dt>
              {f.label}
              {f.archived ? w(" (archived)", " (diarkibkan)") : ""}
            </dt>
            <dd>{showValue(w, f, c.custom[f.id])}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

// --- Duplicates, shared number, merge ---------------------------------------

export function ContactLinksPanel({
  contact: c,
  onOpen,
  onChanged,
}: {
  contact: Contact;
  onOpen: (id: string) => void;
  onChanged: () => void;
}) {
  const w = useWords(),
    { client, workspace } = useCore(),
    a = useAction();
  const links = useResource(
    () => client.execute("contactDuplicates", { id: c.id }),
    "links:" + c.id + ":" + c.revision,
  );
  const [asking, setAsking] = useState<{ other: string; keepOther: boolean }>();
  const canMerge = workspace.role !== "staff";
  const d = links.data;
  if (!d || (!d.sharedNumber && !d.suggestions.length && !d.merges.length))
    return <Notice error={links.error} />;
  const reason = (r: string) =>
    r === "phone"
      ? w("Same phone number", "Nombor telefon sama")
      : r === "email"
        ? w("Same email", "E-mel sama")
        : w("Same name", "Nama sama");
  return (
    <section className="contact-section crm-links">
      <Notice error={links.error} />
      <Notice error={a.error} />
      {d.sharedNumber && (
        <p className="crm-warning" role="note">
          <Warning size={18} aria-hidden />
          <span>
            {d.sharedNumber.primaryId === c.id
              ? w(
                  `${d.sharedNumber.count === 1 ? "Another contact uses" : `${d.sharedNumber.count} other contacts use`} this number. Calls and WhatsApp messages from it attach to this contact.`,
                  `${d.sharedNumber.count === 1 ? "Seorang kenalan lain menggunakan" : `${d.sharedNumber.count} kenalan lain menggunakan`} nombor ini. Panggilan dan mesej WhatsApp daripadanya masuk ke kenalan ini.`,
                )
              : w(
                  `Another contact uses this number. Calls and WhatsApp messages from it attach to ${d.sharedNumber.primaryName}, not this contact.`,
                  `Kenalan lain menggunakan nombor ini. Panggilan dan mesej WhatsApp daripadanya masuk ke ${d.sharedNumber.primaryName}, bukan kenalan ini.`,
                )}
          </span>
        </p>
      )}
      {d.suggestions.length > 0 && (
        <>
          <h3>{w("Possible duplicates", "Mungkin pendua")}</h3>
          {d.suggestions.map((s) => (
            <article className="core-record" key={s.id}>
              <strong>{s.name}</strong>
              <p>
                {[s.phone_e164, s.email].filter(Boolean).join(" · ") ||
                  w("No phone or email", "Tiada telefon atau e-mel")}
                {"\n"}
                {s.reasons.map(reason).join(", ")}
              </p>
              {asking?.other === s.id ? (
                <div className="crm-confirm">
                  <p>
                    {asking.keepOther
                      ? w(
                          `Keep ${s.name} and merge ${c.name} into it.`,
                          `Kekalkan ${s.name} dan gabungkan ${c.name} ke dalamnya.`,
                        )
                      : w(
                          `Keep ${c.name} and merge ${s.name} into it.`,
                          `Kekalkan ${c.name} dan gabungkan ${s.name} ke dalamnya.`,
                        )}{" "}
                    {w(
                      "Notes, consent, calls, chats, bookings and follow-ups move to the one you keep. Its empty details are filled from the other, tags are combined, and do not contact stays on if either has it. You can undo this.",
                      "Nota, persetujuan, panggilan, sembang, tempahan dan susulan dipindahkan ke kenalan yang dikekalkan. Butiran kosongnya diisi daripada yang satu lagi, tag digabungkan, dan jangan hubungi kekal aktif jika salah satunya aktif. Anda boleh membatalkannya.",
                    )}
                  </p>
                  <div className="core-actions">
                    <button
                      className="button button-dark"
                      disabled={a.busy}
                      onClick={async () => {
                        const r = await a.run(() =>
                          client.execute(
                            "mergeContacts",
                            asking.keepOther
                              ? {
                                  survivorId: s.id,
                                  absorbedId: c.id,
                                  survivorRevision: s.revision,
                                  absorbedRevision: c.revision,
                                }
                              : {
                                  survivorId: c.id,
                                  absorbedId: s.id,
                                  survivorRevision: c.revision,
                                  absorbedRevision: s.revision,
                                },
                          ),
                        );
                        if (r) {
                          setAsking(undefined);
                          if (asking.keepOther) onOpen(s.id);
                          else onChanged();
                        }
                      }}
                    >
                      {w("Merge", "Gabungkan")}
                    </button>
                    <button
                      onClick={() =>
                        setAsking({ other: s.id, keepOther: !asking.keepOther })
                      }
                    >
                      {asking.keepOther
                        ? w(`Keep ${c.name} instead`, `Kekalkan ${c.name}`)
                        : w(`Keep ${s.name} instead`, `Kekalkan ${s.name}`)}
                    </button>
                    <button onClick={() => setAsking(undefined)}>
                      {w("Cancel", "Batal")}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="core-actions">
                  {canMerge && (
                    <button
                      className="button secondary-button"
                      disabled={a.busy || c.deletion_pending}
                      onClick={() => setAsking({ other: s.id, keepOther: false })}
                    >
                      {w("Merge…", "Gabungkan…")}
                    </button>
                  )}
                  <button onClick={() => onOpen(s.id)}>{w("Open", "Buka")}</button>
                  <button
                    disabled={a.busy}
                    onClick={async () => {
                      if (
                        await a.run(() =>
                          client.execute("markDistinct", { id: c.id, otherId: s.id }),
                        )
                      )
                        await links.reload();
                    }}
                  >
                    {w("Not the same person", "Bukan orang yang sama")}
                  </button>
                </div>
              )}
            </article>
          ))}
        </>
      )}
      {d.merges.length > 0 && (
        <>
          <h3>{w("Merged contacts", "Kenalan digabungkan")}</h3>
          {d.merges.map((m) => (
            <article className="core-record" key={m.id}>
              <strong>{m.absorbed_name}</strong>
              <p>
                {m.undone_at
                  ? w("Merge undone", "Gabungan dibatalkan")
                  : w("Merged into this contact", "Digabungkan ke kenalan ini")}
              </p>
              <time>
                {new Date(m.undone_at ?? m.created_at).toLocaleString("en-MY", {
                  timeZone: "Asia/Kuala_Lumpur",
                })}
              </time>
              {canMerge && m.undoable && (
                <div className="core-actions">
                  <button
                    disabled={a.busy || c.deletion_pending}
                    onClick={async () => {
                      if (
                        await a.run(() =>
                          client.execute("unmergeContacts", {
                            id: m.id,
                            expectedRevision: c.revision,
                          }),
                        )
                      )
                        onChanged();
                    }}
                  >
                    {w("Undo merge", "Batalkan gabungan")}
                  </button>
                </div>
              )}
            </article>
          ))}
        </>
      )}
    </section>
  );
}

// --- Owner and admin tools: import, export, fields ---------------------------

export function ContactTools({ onImported }: { onImported: () => void }) {
  const w = useWords();
  const [open, setOpen] = useState<"import" | "export" | "fields">();
  const toggle = (v: typeof open) => setOpen(open === v ? undefined : v);
  return (
    <div className="crm-tools">
      <div className="core-actions">
        <button aria-expanded={open === "import"} onClick={() => toggle("import")}>
          <UploadSimple size={16} aria-hidden /> {w("Import CSV", "Import CSV")}
        </button>
        <button aria-expanded={open === "export"} onClick={() => toggle("export")}>
          <DownloadSimple size={16} aria-hidden /> {w("Export CSV", "Eksport CSV")}
        </button>
        <button aria-expanded={open === "fields"} onClick={() => toggle("fields")}>
          <Sliders size={16} aria-hidden /> {w("Contact fields", "Medan kenalan")}
        </button>
      </div>
      {open === "import" && <ImportPanel onImported={onImported} />}
      {open === "export" && <ExportPanel />}
      {open === "fields" && <FieldSettings />}
    </div>
  );
}

function ExportPanel() {
  const w = useWords(),
    { client } = useCore(),
    a = useAction();
  return (
    <section className="crm-panel">
      <h3>{w("Export contacts", "Eksport kenalan")}</h3>
      <p>
        {w(
          "One CSV file with every contact, its fields, do not contact and latest consent. It holds personal data: keep it safe and delete it when you are done.",
          "Satu fail CSV dengan setiap kenalan, medannya, jangan hubungi dan persetujuan terkini. Ia mengandungi data peribadi: simpan dengan selamat dan padamkannya selepas selesai.",
        )}
      </p>
      <Notice error={a.error} />
      <button
        className="button button-dark"
        disabled={a.busy}
        onClick={() =>
          a.run(async () => {
            const blob = await client.exportContacts(),
              url = URL.createObjectURL(blob),
              link = document.createElement("a");
            link.href = url;
            link.download = `contacts-${new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kuala_Lumpur" })}.csv`;
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
            return true;
          })
        }
      >
        {a.busy ? w("Preparing…", "Menyediakan…") : w("Download CSV", "Muat turun CSV")}
      </button>
    </section>
  );
}

const IMPORT_ERRORS: Record<string, [string, string]> = {
  NAME_OR_PHONE_REQUIRED: ["No name or phone", "Tiada nama atau telefon"],
  INVALID_PHONE: ["Phone number not recognised", "Nombor telefon tidak dikenali"],
  INVALID_EMAIL: ["Email not valid", "E-mel tidak sah"],
  INVALID_TAG: ["A tag is too long or has odd characters", "Tag terlalu panjang atau ada aksara pelik"],
  TOO_MANY_TAGS: ["More than 20 tags", "Lebih daripada 20 tag"],
  INVALID_LEAD_STATUS: ["Lead status not recognised", "Status prospek tidak dikenali"],
  INVALID_SOURCE: ["Source not recognised", "Sumber tidak dikenali"],
  INVALID_LANGUAGE: ["Language not recognised", "Bahasa tidak dikenali"],
  INVALID_DO_NOT_CONTACT: ["Do not contact must be yes or no", "Jangan hubungi mesti ya atau tidak"],
  INVALID_FIELD_VALUE: ["A field value is not in the right form", "Nilai medan tidak dalam bentuk yang betul"],
  UNKNOWN_FIELD: ["A field was archived", "Satu medan telah diarkibkan"],
  DUPLICATE_IN_FILE: ["Same phone as an earlier row", "Telefon sama dengan baris sebelumnya"],
  NAME_TOO_LONG: ["Name longer than 120 characters", "Nama lebih daripada 120 aksara"],
};

function ImportPanel({ onImported }: { onImported: () => void }) {
  const w = useWords(),
    { client } = useCore(),
    a = useAction(),
    fields = useContactFields();
  const [file, setFile] = useState<{ name: string; header: string[]; body: string[][] }>(),
    [columns, setColumns] = useState<ImportColumn[]>([]),
    [plan, setPlan] = useState<ImportPlan>(),
    [done, setDone] = useState<ImportPlan["counts"]>(),
    [readError, setReadError] = useState<string>();
  const active = (fields.data ?? []).filter((f) => !f.archived);
  const options: { value: ImportColumn; label: string }[] = [
    { value: "ignore", label: w("Skip this column", "Langkau lajur ini") },
    { value: "name", label: w("Name", "Nama") },
    { value: "phone", label: w("Phone", "Telefon") },
    { value: "email", label: w("Email", "E-mel") },
    { value: "tags", label: w("Tags", "Tag") },
    { value: "leadStatus", label: w("Lead status", "Status prospek") },
    { value: "source", label: w("Source", "Sumber") },
    { value: "preferredLanguage", label: w("Language", "Bahasa") },
    { value: "doNotContact", label: w("Do not contact", "Jangan hubungi") },
    ...active.map((f) => ({ value: `custom:${f.id}` as ImportColumn, label: f.label })),
  ];
  const rows = () =>
    (file?.body ?? []).map((r) => {
      const out: Record<string, unknown> & { custom?: Record<string, string> } = {};
      columns.forEach((col, i) => {
        const v = r[i] ?? "";
        if (col === "ignore" || !v.trim()) return;
        if (col.startsWith("custom:"))
          out.custom = { ...out.custom, [col.slice(7)]: v.slice(0, 500) };
        else out[col] = v.slice(0, col === "tags" ? 800 : 300);
      });
      return out;
    });
  const errText = (code: string) => {
    const t = IMPORT_ERRORS[code];
    return t ? w(t[0], t[1]) : code;
  };
  return (
    <section className="crm-panel">
      <h3>{w("Import contacts from a CSV file", "Import kenalan daripada fail CSV")}</h3>
      <p>
        {w(
          `Up to ${MAX_IMPORT_ROWS} rows. A row whose phone matches a contact only fills its empty details and adds tags: nothing is replaced, do not contact is never turned off, and consent is never imported. Nobody is messaged.`,
          `Sehingga ${MAX_IMPORT_ROWS} baris. Baris yang telefonnya sepadan dengan kenalan hanya mengisi butiran yang kosong dan menambah tag: tiada yang diganti, jangan hubungi tidak pernah dimatikan, dan persetujuan tidak diimport. Tiada sesiapa dihantar mesej.`,
        )}
      </p>
      <Notice error={a.error} />
      {readError && (
        <p className="storage-warning" role="alert">
          {readError}
        </p>
      )}
      {done && (
        <p className="core-success" role="status">
          {w(
            `Imported: ${done.create} added, ${done.update} updated, ${done.skip} unchanged, ${done.error} skipped with a problem.`,
            `Diimport: ${done.create} ditambah, ${done.update} dikemas kini, ${done.skip} tidak berubah, ${done.error} dilangkau kerana masalah.`,
          )}
        </p>
      )}
      <Field label={w("CSV file", "Fail CSV")}>
        <input
          type="file"
          accept=".csv,text/csv"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            setPlan(undefined);
            setDone(undefined);
            setReadError(undefined);
            setFile(undefined);
            if (!f) return;
            if (f.size > 2 * 1024 * 1024)
              return setReadError(w("The file is larger than 2 MB.", "Fail lebih besar daripada 2 MB."));
            try {
              const table = parseCsv(await f.text());
              if (table.length < 2)
                return setReadError(w("The file has no rows under the header.", "Fail tiada baris di bawah tajuk."));
              if (table.length - 1 > MAX_IMPORT_ROWS)
                return setReadError(
                  w(
                    `The file has more than ${MAX_IMPORT_ROWS} rows. Split it into smaller files.`,
                    `Fail mempunyai lebih daripada ${MAX_IMPORT_ROWS} baris. Pecahkan kepada fail yang lebih kecil.`,
                  ),
                );
              const [header, ...body] = table;
              setFile({ name: f.name, header, body });
              setColumns(header.map((h) => guessColumn(h, active)));
            } catch (err) {
              setReadError(
                err instanceof CsvError
                  ? w("The file could not be read: a quote is never closed.", "Fail tidak dapat dibaca: tanda petik tidak ditutup.")
                  : w("The file could not be read.", "Fail tidak dapat dibaca."),
              );
            }
          }}
        />
      </Field>
      {file && (
        <>
          <h4>
            {w(`Columns in ${file.name}`, `Lajur dalam ${file.name}`)} ·{" "}
            {w(`${file.body.length} rows`, `${file.body.length} baris`)}
          </h4>
          <div className="crm-columns">
            {file.header.map((h, i) => (
              <Field key={i} label={h || w(`Column ${i + 1}`, `Lajur ${i + 1}`)}>
                <Picker
                  value={columns[i] ?? "ignore"}
                  onChange={(v) => {
                    setPlan(undefined);
                    setColumns(columns.map((c, j) => (j === i ? v : c)));
                  }}
                  options={options}
                />
              </Field>
            ))}
          </div>
          <div className="core-actions">
            <button
              className="button secondary-button"
              disabled={a.busy || !columns.some((c) => c === "name" || c === "phone")}
              onClick={async () => {
                setDone(undefined);
                const p = await a.run(() =>
                  client.execute("previewImport", { rows: rows() as never }),
                );
                if (p) setPlan(p);
              }}
            >
              {w("Check file", "Semak fail")}
            </button>
          </div>
        </>
      )}
      {plan && (
        <>
          <p role="status">
            {w(
              `${plan.counts.create} new, ${plan.counts.update} to update, ${plan.counts.skip} unchanged, ${plan.counts.error} with a problem.`,
              `${plan.counts.create} baharu, ${plan.counts.update} akan dikemas kini, ${plan.counts.skip} tidak berubah, ${plan.counts.error} bermasalah.`,
            )}
          </p>
          <ul className="crm-plan">
            {plan.rows
              .filter((r) => r.action !== "skip")
              .slice(0, 50)
              .map((r) => (
                <li key={r.row} data-action={r.action}>
                  <span>
                    {w("Row", "Baris")} {r.row + 1}
                  </span>
                  <strong>{r.name ?? r.phone ?? "—"}</strong>
                  <small>
                    {r.action === "error"
                      ? errText(r.error ?? "")
                      : r.action === "create"
                        ? w("New contact", "Kenalan baharu")
                        : w(
                            `Fills ${r.fields.length} empty detail${r.fields.length === 1 ? "" : "s"}`,
                            `Mengisi ${r.fields.length} butiran kosong`,
                          )}
                  </small>
                </li>
              ))}
          </ul>
          {plan.counts.create + plan.counts.update > 0 && (
            <button
              className="button button-dark"
              disabled={a.busy}
              onClick={async () => {
                const r = await a.run(() =>
                  client.execute("importContacts", { rows: rows() as never, hash: plan.hash }),
                );
                if (r) {
                  setDone(r.counts);
                  setPlan(undefined);
                  setFile(undefined);
                  onImported();
                }
              }}
            >
              {a.busy
                ? w("Importing…", "Mengimport…")
                : w(
                    `Import ${plan.counts.create + plan.counts.update} contacts`,
                    `Import ${plan.counts.create + plan.counts.update} kenalan`,
                  )}
            </button>
          )}
        </>
      )}
    </section>
  );
}

function FieldSettings() {
  const w = useWords(),
    { client } = useCore(),
    a = useAction(),
    fields = useContactFields();
  const [label, setLabel] = useState(""),
    [kind, setKind] = useState<ContactField["kind"]>("text"),
    [options, setOptions] = useState("");
  const list = fields.data ?? [];
  const activeCount = list.filter((f) => !f.archived).length;
  return (
    <section className="crm-panel">
      <h3>{w("Contact fields", "Medan kenalan")}</h3>
      <p>
        {w(
          `Your own details for each contact, such as car model or birthday. ${activeCount} of 10 in use. Archiving hides a field and keeps its values.`,
          `Butiran anda sendiri bagi setiap kenalan, seperti model kereta atau hari lahir. ${activeCount} daripada 10 digunakan. Mengarkib menyembunyikan medan dan menyimpan nilainya.`,
        )}
      </p>
      <Notice {...a} />
      <Notice error={fields.error} />
      {list.map((f) => (
        <article className="core-record" key={f.id}>
          <strong>
            {f.label}
            {f.archived ? w(" (archived)", " (diarkibkan)") : ""}
          </strong>
          <p>
            {kindLabel(w, f.kind)}
            {f.options.length ? ": " + f.options.join(", ") : ""}
          </p>
          <div className="core-actions">
            <button
              disabled={a.busy}
              onClick={async () => {
                if (
                  await a.run(() =>
                    client.execute("updateContactField", {
                      id: f.id,
                      expectedRevision: f.revision,
                      label: f.label,
                      options: f.options,
                      position: f.position,
                      archived: !f.archived,
                    }),
                  )
                )
                  await fields.reload();
              }}
            >
              {f.archived ? w("Restore", "Pulihkan") : w("Archive", "Arkibkan")}
            </button>
          </div>
        </article>
      ))}
      <form
        className="core-form"
        onSubmit={async (e) => {
          e.preventDefault();
          const r = await a.run(() =>
            client.execute("createContactField", {
              label,
              kind,
              options:
                kind === "choice"
                  ? options.split(",").map((o) => o.trim()).filter(Boolean)
                  : [],
            }),
          );
          if (r) {
            setLabel("");
            setOptions("");
            await fields.reload();
          }
        }}
      >
        <fieldset disabled={a.busy || activeCount >= 10}>
          <div className="field-pair">
            <Field label={w("Field name", "Nama medan")}>
              <input
                required
                maxLength={40}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </Field>
            <Field label={w("Kind", "Jenis")}>
              <Picker
                value={kind}
                onChange={setKind}
                options={fieldKinds.map((k) => ({ value: k, label: kindLabel(w, k) }))}
              />
            </Field>
          </div>
          {kind === "choice" && (
            <Field
              label={w("Choices", "Pilihan")}
              hint={w("Separate with commas", "Pisahkan dengan koma")}
            >
              <input
                required
                maxLength={1200}
                value={options}
                onChange={(e) => setOptions(e.target.value)}
              />
            </Field>
          )}
          <button className="button secondary-button">
            {w("Add field", "Tambah medan")}
          </button>
        </fieldset>
      </form>
    </section>
  );
}

export function ContactFilters({
  tag,
  status,
  onChange,
}: {
  tag: string;
  status: LeadStatus | "";
  onChange: (v: { tag: string; status: LeadStatus | "" }) => void;
}) {
  const w = useWords();
  return (
    <div className="crm-filters">
      <Picker
        label={w("Lead status", "Status prospek")}
        value={status}
        onChange={(v) => onChange({ tag, status: v })}
        options={[
          { value: "" as const, label: w("Any status", "Semua status") },
          ...leadStatuses.map((s) => ({ value: s, label: leadStatusLabel(w, s) })),
        ]}
      />
      <input
        aria-label={w("Filter by tag", "Tapis mengikut tag")}
        placeholder={w("Tag", "Tag")}
        value={tag}
        maxLength={32}
        onChange={(e) => onChange({ tag: e.target.value, status })}
      />
    </div>
  );
}
