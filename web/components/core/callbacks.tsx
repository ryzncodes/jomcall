"use client";
// "Callbacks": the callback workflows (outbound design, section 7). A
// workflow starts after a missed call, or when a follow-up stays open for a
// set number of hours, and then waits, sends an approved WhatsApp template
// or adds a task for staff. Every member reads; owners and admins create,
// edit, publish and switch workflows on or off. Every record comes from the
// workflow commands; on an error the screen says so and offers a retry.
import { useEffect, useState } from "react";
import type {
  WorkflowDetail,
  WorkflowDraft,
  WorkflowStep,
  WorkflowSummary,
  WorkflowTemplate,
  WorkflowTrigger,
} from "../../../packages/contracts/src/workflow";
import { Picker } from "@/components/picker";
import { CoreError } from "@/lib/core/client";
import {
  HOUR_CHOICES,
  RUN_STATE_WORDS,
  STEP_WORDS,
  TRIGGER_WORDS,
  WAIT_CHOICES,
  draftProblem,
  moveStep,
  reasonWords,
  starterDraft,
  waitWords,
  type Pair,
} from "@/lib/core/workflow-rules";
import { useExperience } from "../experience";
import { Field } from "./field";
import { Heading, Loading, errorText, useCore, useResource, useWords } from "./state";
import { useKlWhen, usePair } from "./follow-up-actions";

// Workflow refusals the general error text does not word.
const REFUSAL_WORDS: Record<string, Pair> = {
  CONFLICT: [
    "Someone else changed this workflow. The latest version is shown; make your change again.",
    "Orang lain telah mengubah aliran kerja ini. Versi terkini ditunjukkan; buat perubahan anda sekali lagi.",
  ],
  INVALID_HOURS: ["Choose between 1 and 72 hours.", "Pilih antara 1 hingga 72 jam."],
  INVALID_STEPS: [
    "Check the steps: 1 to 6 steps, with at least one template or task.",
    "Semak langkah: 1 hingga 6 langkah, dengan sekurang-kurangnya satu templat atau tugasan.",
  ],
  TEMPLATE_UNUSABLE: [
    "A chosen template cannot be used: it must be this workspace's, with no variables, for utility or marketing.",
    "Templat yang dipilih tidak boleh digunakan: ia mesti milik ruang kerja ini, tanpa pemboleh ubah, untuk utiliti atau pemasaran.",
  ],
  NOT_PUBLISHED: [
    "Publish the workflow before switching it on.",
    "Terbitkan aliran kerja sebelum menghidupkannya.",
  ],
  TOO_MANY_WORKFLOWS: [
    "A workspace has at most 20 workflows.",
    "Satu ruang kerja ada paling banyak 20 aliran kerja.",
  ],
  INVALID_NAME: ["Give the workflow a name.", "Beri nama aliran kerja."],
};

function useRefusal() {
  const say = usePair(),
    { locale } = useExperience();
  return (err: unknown) => {
    const code = err instanceof CoreError ? err.code : null;
    return code && REFUSAL_WORDS[code] ? say(REFUSAL_WORDS[code]) : errorText(err, locale === "ms");
  };
}

export function LocalCallbacks() {
  const w = useWords(),
    { client, workspace } = useCore();
  const manager = workspace.role !== "staff";
  const list = useResource(() => client.execute("workflows", {}), "workflows");
  const [openId, setOpenId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const data = list.data;
  return (
    <div className="follow-ups callbacks">
      <Heading
        title={w("Callbacks", "Panggilan balik")}
        description={w(
          "Workflows that act after a missed call, or when a follow-up stays open: they wait, send an approved WhatsApp template to customers who agreed to WhatsApp, or add a task for your team.",
          "Aliran kerja yang bertindak selepas panggilan terlepas, atau apabila susulan masih terbuka: ia menunggu, menghantar templat WhatsApp yang diluluskan kepada pelanggan yang bersetuju menerima WhatsApp, atau menambah tugasan untuk pasukan anda.",
        )}
      />
      {!data ? (
        <Loading error={list.error} />
      ) : (
        <>
          {!data.whatsappConnected && (
            <p className="core-panel callbacks-note" role="note">
              {w(
                "WhatsApp is not connected, so workflows can only add tasks for staff. WhatsApp template steps open once a number is connected.",
                "WhatsApp belum disambungkan, jadi aliran kerja hanya boleh menambah tugasan untuk kakitangan. Langkah templat WhatsApp dibuka selepas nombor disambungkan.",
              )}
            </p>
          )}
          <p className="follow-up-assignee">
            {w(
              "Templates are sent only between 09:00 and 21:00 Kuala Lumpur time; outside those hours a run waits. Tasks are added at any time. A caller is not started again by the same workflow within 7 days.",
              "Templat dihantar hanya antara 09:00 hingga 21:00 waktu Kuala Lumpur; di luar waktu itu aliran menunggu. Tugasan ditambah pada bila-bila masa. Pemanggil tidak dimulakan semula oleh aliran kerja yang sama dalam 7 hari.",
            )}
          </p>
          {manager && (
            <div className="core-actions follow-up-add-bar">
              <button
                type="button"
                className="button button-small button-dark"
                aria-expanded={adding}
                onClick={() => setAdding((v) => !v)}
              >
                {w("New workflow", "Aliran kerja baharu")}
              </button>
            </div>
          )}
          {adding && (
            <CreateForm
              onCancel={() => setAdding(false)}
              onDone={(made) => {
                setAdding(false);
                setOpenId(made.id);
                void list.reload();
              }}
            />
          )}
          {data.items.length === 0 ? (
            <p className="core-panel core-empty">
              {manager
                ? w(
                    "No workflows yet. Start one with New workflow.",
                    "Belum ada aliran kerja. Mulakan dengan Aliran kerja baharu.",
                  )
                : w(
                    "No workflows yet. Owners and admins set them up.",
                    "Belum ada aliran kerja. Pemilik dan pentadbir menyediakannya.",
                  )}
            </p>
          ) : (
            <ul className="follow-up-list">
              {data.items.map((s) => (
                <li key={s.id}>
                  {openId === s.id ? (
                    <Editor
                      id={s.id}
                      manager={manager}
                      templates={data.templates}
                      whatsappConnected={data.whatsappConnected}
                      onClose={() => setOpenId(null)}
                      onChanged={() => void list.reload()}
                    />
                  ) : (
                    <SummaryCard summary={s} onOpen={() => setOpenId(s.id)} manager={manager} />
                  )}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

function SummaryCard({
  summary: s,
  onOpen,
  manager,
}: {
  summary: WorkflowSummary;
  onOpen: () => void;
  manager: boolean;
}) {
  const w = useWords(),
    say = usePair();
  return (
    <article className="core-panel follow-up-item">
      <div className="follow-up-meta">
        <strong>{s.enabled ? w("On", "Hidup") : w("Off", "Mati")}</strong>
        <span>{say(TRIGGER_WORDS[s.trigger])}</span>
        <span>
          {s.published
            ? w(`Version ${s.published.number}`, `Versi ${s.published.number}`)
            : w("Not published", "Belum diterbitkan")}
        </span>
        {s.published && s.draftChanged && <span>{w("Unpublished changes", "Perubahan belum diterbitkan")}</span>}
      </div>
      <p className="follow-up-text">{s.name}</p>
      <div className="follow-up-foot">
        <span className="follow-up-assignee">
          {w(`${s.activeRuns} running now`, `${s.activeRuns} sedang berjalan`)}
        </span>
        <button type="button" className="button button-small secondary-button" onClick={onOpen}>
          {manager ? w("Open", "Buka") : w("View", "Lihat")}
        </button>
      </div>
    </article>
  );
}

function CreateForm({ onCancel, onDone }: { onCancel: () => void; onDone: (d: WorkflowDetail) => void }) {
  const w = useWords(),
    say = usePair(),
    refusal = useRefusal(),
    { client } = useCore();
  const [name, setName] = useState("");
  const [trigger, setTrigger] = useState<WorkflowTrigger>("missed_call");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <form
      className="core-panel follow-up-assign follow-up-add"
      onSubmit={async (e) => {
        e.preventDefault();
        if (saving) return;
        const clean = name.trim();
        if (!clean) {
          setError(say(REFUSAL_WORDS.INVALID_NAME));
          return;
        }
        setSaving(true);
        setError(undefined);
        try {
          onDone(await client.execute("createWorkflow", { name: clean, trigger, draft: starterDraft(trigger, w) }));
        } catch (err) {
          setError(refusal(err));
        } finally {
          setSaving(false);
        }
      }}
    >
      <Field label={w("Name", "Nama")}>
        <input
          required
          maxLength={80}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={w("Missed call callback", "Panggilan balik selepas terlepas")}
        />
      </Field>
      <Field label={w("Starts", "Bermula")}>
        <Picker
          value={trigger}
          onChange={setTrigger}
          options={(Object.keys(TRIGGER_WORDS) as WorkflowTrigger[]).map((k) => ({
            value: k,
            label: say(TRIGGER_WORDS[k]),
          }))}
        />
      </Field>
      {error && (
        <p className="storage-warning" role="alert">
          {error}
        </p>
      )}
      <div className="core-actions">
        <button className="button button-small button-dark" disabled={saving}>
          {w("Create", "Cipta")}
        </button>
        <button type="button" className="button button-small secondary-button" onClick={onCancel}>
          {w("Cancel", "Batal")}
        </button>
      </div>
    </form>
  );
}

function Editor({
  id,
  manager,
  templates,
  whatsappConnected,
  onClose,
  onChanged,
}: {
  id: string;
  manager: boolean;
  templates: WorkflowTemplate[];
  whatsappConnected: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const w = useWords(),
    say = usePair(),
    refusal = useRefusal(),
    when = useKlWhen(),
    { client } = useCore(),
    { href } = useExperience();
  const detail = useResource(() => client.execute("workflow", { id }), "workflow|" + id);
  // The workflow as last answered by a command, until the next read is newer.
  const [answer, setAnswer] = useState<WorkflowDetail>();
  const d =
    answer && detail.data ? (answer.revision >= detail.data.revision ? answer : detail.data) : (answer ?? detail.data);
  // The edit in progress, started from the stored draft; null when untouched.
  const [edit, setEdit] = useState<{ name: string; draft: WorkflowDraft; base: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // A revision moved under an edit: the edit is dropped and the latest shown.
  useEffect(() => {
    if (edit && d && d.revision !== edit.base) setEdit(null);
  }, [d, edit]);
  if (!d) return <Loading error={detail.error} />;

  const name = edit?.name ?? d.name;
  const draft = edit?.draft ?? d.draft;
  const change = (next: Partial<{ name: string; draft: WorkflowDraft }>) =>
    setEdit({ name, draft, base: d.revision, ...next });
  const setSteps = (steps: WorkflowStep[]) => change({ draft: { ...draft, steps } });
  const usable = templates.filter((t) => t.status === "approved");
  const problem = draftProblem(draft, d.trigger, usable);

  const run = async (go: () => Promise<WorkflowDetail>) => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const next = await go();
      setAnswer(next);
      setEdit(null);
      onChanged();
    } catch (err) {
      setError(refusal(err));
      if (err instanceof CoreError && err.code === "CONFLICT") {
        setEdit(null);
        void detail.reload();
      }
    } finally {
      setBusy(false);
    }
  };
  const save = () =>
    run(() => client.execute("saveWorkflow", { id, name: name.trim(), draft, expectedRevision: d.revision }));
  const publish = () => run(() => client.execute("publishWorkflow", { id, expectedRevision: d.revision }));
  const toggle = () =>
    run(() => client.execute("enableWorkflow", { id, enabled: !d.enabled, expectedRevision: d.revision }));

  const templateOptions = templates.map((t) => ({
    value: t.id,
    label: `${t.name} (${t.language})${t.status === "approved" ? "" : " · " + w("not approved", "belum diluluskan")}`,
    disabled: t.status !== "approved",
  }));
  const addOptions: { kind: WorkflowStep["kind"]; label: Pair; disabled: boolean }[] = [
    { kind: "wait", label: STEP_WORDS.wait, disabled: false },
    { kind: "template", label: STEP_WORDS.template, disabled: !whatsappConnected || usable.length === 0 },
    { kind: "task", label: STEP_WORDS.task, disabled: false },
  ];
  const newStep = (kind: WorkflowStep["kind"]): WorkflowStep =>
    kind === "wait"
      ? { kind: "wait", minutes: 60 }
      : kind === "template"
        ? { kind: "template", templateId: usable[0]!.id }
        : { kind: "task", text: "" };

  return (
    <article className="core-panel follow-up-item callbacks-editor">
      <div className="follow-up-meta">
        <strong>{d.enabled ? w("On", "Hidup") : w("Off", "Mati")}</strong>
        <span>{say(TRIGGER_WORDS[d.trigger])}</span>
        <span>
          {d.published
            ? w(
                `Version ${d.published.number}, published ${when(d.published.publishedAt)}`,
                `Versi ${d.published.number}, diterbitkan ${when(d.published.publishedAt)}`,
              )
            : w("Not published", "Belum diterbitkan")}
        </span>
      </div>
      {manager ? (
        <Field label={w("Name", "Nama")}>
          <input maxLength={80} value={name} onChange={(e) => change({ name: e.target.value })} />
        </Field>
      ) : (
        <p className="follow-up-text">{d.name}</p>
      )}
      {d.trigger === "open_item" &&
        (manager ? (
          <Field label={w("Start when a follow-up is still open after", "Mula apabila susulan masih terbuka selepas")}>
            <Picker
              value={draft.hours ?? 4}
              onChange={(h) => change({ draft: { ...draft, hours: h } })}
              options={HOUR_CHOICES.map((h) => ({ value: h, label: w(`${h} hours`, `${h} jam`) }))}
            />
          </Field>
        ) : (
          <p className="follow-up-assignee">
            {w(
              `Starts when a follow-up is still open after ${draft.hours} hours.`,
              `Bermula apabila susulan masih terbuka selepas ${draft.hours} jam.`,
            )}
          </p>
        ))}
      <h3 className="callbacks-steps-title">{w("Steps", "Langkah")}</h3>
      <ol className="callbacks-steps">
        {draft.steps.map((s, i) => (
          <li key={i} className="callbacks-step">
            <span className="follow-up-meta">
              <strong>
                {i + 1}. {say(STEP_WORDS[s.kind])}
              </strong>
            </span>
            {!manager ? (
              <p className="follow-up-text">
                {s.kind === "wait"
                  ? say(waitWords(s.minutes))
                  : s.kind === "template"
                    ? (templates.find((t) => t.id === s.templateId)?.name ?? w("Template removed", "Templat dibuang"))
                    : s.text}
              </p>
            ) : s.kind === "wait" ? (
              <Picker
                label={w("Wait for", "Tunggu selama")}
                value={s.minutes}
                onChange={(m) => setSteps(draft.steps.map((x, j) => (j === i ? { kind: "wait", minutes: m } : x)))}
                options={[
                  ...WAIT_CHOICES.map((c) => ({ value: c.minutes, label: say(c.label) })),
                  ...(WAIT_CHOICES.some((c) => c.minutes === s.minutes)
                    ? []
                    : [{ value: s.minutes, label: say(waitWords(s.minutes)) }]),
                ]}
              />
            ) : s.kind === "template" ? (
              <Picker
                label={w("Template", "Templat")}
                value={s.templateId}
                placeholder={w("Choose a template", "Pilih templat")}
                disabled={!whatsappConnected}
                onChange={(t) => setSteps(draft.steps.map((x, j) => (j === i ? { kind: "template", templateId: t } : x)))}
                options={templateOptions}
              />
            ) : (
              <Field label={w("Task for staff", "Tugasan untuk kakitangan")}>
                <input
                  maxLength={200}
                  value={s.text}
                  onChange={(e) =>
                    setSteps(draft.steps.map((x, j) => (j === i ? { kind: "task", text: e.target.value } : x)))
                  }
                />
              </Field>
            )}
            {manager && (
              <div className="core-actions">
                <button
                  type="button"
                  className="button button-small secondary-button"
                  disabled={i === 0}
                  aria-label={w(`Move step ${i + 1} up`, `Alih langkah ${i + 1} ke atas`)}
                  onClick={() => setSteps(moveStep(draft.steps, i, -1))}
                >
                  {w("Up", "Atas")}
                </button>
                <button
                  type="button"
                  className="button button-small secondary-button"
                  disabled={i === draft.steps.length - 1}
                  aria-label={w(`Move step ${i + 1} down`, `Alih langkah ${i + 1} ke bawah`)}
                  onClick={() => setSteps(moveStep(draft.steps, i, 1))}
                >
                  {w("Down", "Bawah")}
                </button>
                <button
                  type="button"
                  className="button button-small secondary-button"
                  aria-label={w(`Remove step ${i + 1}`, `Buang langkah ${i + 1}`)}
                  onClick={() => setSteps(draft.steps.filter((_, j) => j !== i))}
                >
                  {w("Remove", "Buang")}
                </button>
              </div>
            )}
          </li>
        ))}
      </ol>
      {manager && draft.steps.length < 6 && (
        <div className="core-actions" role="group" aria-label={w("Add a step", "Tambah langkah")}>
          {addOptions.map((o) => (
            <button
              key={o.kind}
              type="button"
              className="button button-small secondary-button"
              disabled={o.disabled}
              onClick={() => setSteps([...draft.steps, newStep(o.kind)])}
            >
              + {say(o.label)}
            </button>
          ))}
        </div>
      )}
      {manager && whatsappConnected && usable.length === 0 && (
        <p className="follow-up-assignee">
          {w(
            "No approved template without variables yet. Add one in WhatsApp settings.",
            "Belum ada templat diluluskan tanpa pemboleh ubah. Tambah satu dalam tetapan WhatsApp.",
          )}{" "}
          <a className="follow-up-link" href={href("/app/whatsapp")}>
            {w("WhatsApp settings", "Tetapan WhatsApp")}
          </a>
        </p>
      )}
      {manager && edit && problem && <p className="follow-up-assignee">{say(problem)}</p>}
      {error && (
        <p className="storage-warning" role="alert">
          {error}
        </p>
      )}
      <div className="follow-up-foot">
        {manager ? (
          <div className="core-actions">
            {edit ? (
              <>
                <button
                  type="button"
                  className="button button-small button-dark"
                  disabled={busy || !name.trim()}
                  onClick={save}
                >
                  {w("Save draft", "Simpan draf")}
                </button>
                <button type="button" className="button button-small secondary-button" onClick={() => setEdit(null)}>
                  {w("Discard changes", "Buang perubahan")}
                </button>
              </>
            ) : (
              <>
                {d.draftChanged && (
                  <button
                    type="button"
                    className="button button-small button-dark"
                    disabled={busy || !!problem}
                    onClick={publish}
                  >
                    {w("Publish", "Terbitkan")}
                  </button>
                )}
                <button
                  type="button"
                  className="button button-small secondary-button"
                  disabled={busy || (!d.enabled && !d.published)}
                  onClick={toggle}
                >
                  {d.enabled ? w("Switch off", "Matikan") : w("Switch on", "Hidupkan")}
                </button>
              </>
            )}
          </div>
        ) : (
          <span />
        )}
        <button type="button" className="button button-small secondary-button" onClick={onClose}>
          {w("Close", "Tutup")}
        </button>
      </div>
      {manager && !edit && !d.enabled && d.published && (
        <p className="follow-up-assignee">
          {w(
            "Switching on starts it for missed calls or open follow-ups from now on, not earlier ones.",
            "Menghidupkannya memulakan aliran untuk panggilan terlepas atau susulan terbuka mulai sekarang, bukan yang lebih awal.",
          )}
        </p>
      )}
      {manager && d.enabled && (
        <p className="follow-up-assignee">
          {w(
            "Switching off stops every run in progress.",
            "Mematikannya menghentikan setiap aliran yang sedang berjalan.",
          )}
        </p>
      )}
      <Runs detail={d} />
    </article>
  );
}

function Runs({ detail }: { detail: WorkflowDetail }) {
  const w = useWords(),
    say = usePair(),
    when = useKlWhen(),
    { href } = useExperience();
  return (
    <section className="callbacks-runs" aria-label={w("Recent runs", "Aliran terkini")}>
      <h3 className="callbacks-steps-title">{w("Recent runs", "Aliran terkini")}</h3>
      {detail.runs.length === 0 ? (
        <p className="follow-up-assignee">{w("No runs yet.", "Belum ada aliran.")}</p>
      ) : (
        <ul className="callbacks-run-list">
          {detail.runs.map((r) => (
            <li key={r.id}>
              <div className="follow-up-meta">
                <strong>{say(RUN_STATE_WORDS[r.state])}</strong>
                <span>{when(r.startedAt)}</span>
                <span>{r.contact?.name ?? w("Unknown caller", "Pemanggil tidak dikenali")}</span>
                <span>{w(`version ${r.revisionNumber}`, `versi ${r.revisionNumber}`)}</span>
              </div>
              {r.stopReason && (
                <p className="follow-up-assignee">
                  {w("Stopped: ", "Dihentikan: ")}
                  {say(reasonWords(r.stopReason))}
                </p>
              )}
              {r.state === "active" && r.nextAt && (
                <p className="follow-up-assignee">
                  {w(`Next step ${when(r.nextAt)}`, `Langkah seterusnya ${when(r.nextAt)}`)}
                </p>
              )}
              {r.steps.length > 0 && (
                <ul className="callbacks-run-steps">
                  {r.steps.map((s) => (
                    <li key={s.index}>
                      {s.index + 1}. {say(STEP_WORDS[s.kind])}:{" "}
                      {s.outcome === "done" ? w("done", "selesai") : w("skipped", "dilangkau")}
                      {s.reason && <> ({say(reasonWords(s.reason))})</>}
                    </li>
                  ))}
                </ul>
              )}
              <div className="core-actions">
                {r.callId && (
                  <a className="follow-up-link" href={href(`/app/calls?call=${r.callId}`)}>
                    {w("View call", "Lihat panggilan")}
                  </a>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
