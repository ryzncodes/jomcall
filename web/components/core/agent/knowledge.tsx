"use client";
import { LiveSaved } from "./live";
import { Picker } from "@/components/picker";
import { useEffect, useId, useMemo, useState } from "react";
import { readKnowledgeText } from "@/lib/core/text-file";
import type {
  Agent,
  Knowledge,
} from "../../../../packages/contracts/src/core";
import { Field } from "../field";
import { KnowledgeCoreEditor, type Adding, type Filter } from "../knowledge-core";
import {
  CoreContext,
  useCore,
  useWords,
  useResource,
  useAction,
  Notice,
  errorText,
} from "../state";
import { useExperience } from "../../experience";
import { SetupStages, type Loaded } from "../setup/flow";
import { useAgentPage } from "./store";

// What it knows (round two, 2026-12-03): one searchable list of facts,
// prices, rules and the older notes, with filter chips and one Add menu.
// "From a photo, PDF or pasted text" opens an import session (the setup
// reader and its review list, apart from guided setup's session); it shows
// only while the reader is on. Each row form keeps its own Save button;
// every write goes through the page's queue.
export function Knowledge() {
  const w = useWords(),
    { agentId, queue, reloadKey, locked, refreshChanges, announce } =
      useAgentPage(),
    { client } = useCore(),
    searchId = useId();
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState<Adding>(null);
  const [importing, setImporting] = useState(false);
  // Changes after an import is added, so the lists read again.
  const [added, setAdded] = useState(0);
  const importClient = useMemo(() => client.forImport(), [client]);
  // Whether the reader is on, and whether an import is waiting to be checked.
  const imp = useResource(
    () => importClient.execute("setup", { id: agentId }),
    agentId + "|import|" + added + "|" + importing,
  );
  const readerOn = imp.data?.reader === "ready";
  // An import opened and left with nothing added is not "waiting".
  const waiting =
    !!imp.data?.session &&
    (imp.data.uploads.length > 0 || imp.data.items.length > 0);
  const chips: { id: Filter; label: string }[] = [
    { id: "all", label: w("All", "Semua") },
    { id: "facts", label: w("Facts", "Fakta") },
    { id: "prices", label: w("Prices", "Harga") },
    { id: "rules", label: w("Rules", "Peraturan") },
    { id: "notes", label: w("Notes", "Nota") },
  ];
  const add = (what: Exclude<Adding, null> | "document") => {
    if (what === "document") return setImporting(true);
    setQuery("");
    setFilter(what === "fact" ? "facts" : what === "rule" ? "rules" : "prices");
    setAdding(what);
  };

  if (importing)
    return (
      <section className="agent-view" aria-label={w("Add from a document", "Tambah daripada dokumen")}>
        <ImportPanel
          client={importClient}
          agentId={agentId}
          onLeave={() => setImporting(false)}
          onApplied={(revision) => {
            if (revision > queue.revision()) queue.setRevision(revision);
            setImporting(false);
            setAdded((n) => n + 1);
            refreshChanges();
            announce(
              w(
                "Added to your agent. Callers hear it after you publish.",
                "Ditambah kepada ejen anda. Pemanggil mendengarnya selepas anda terbitkan.",
              ),
            );
          }}
        />
      </section>
    );

  return (
    <section className="agent-view" aria-labelledby="agent-knowledge-h">
      <h2 id="agent-knowledge-h">{w("What it knows", "Apa yang ejen tahu")}</h2>
      <div className="knowledge-bar">
        <label className="sr-only" htmlFor={searchId}>
          {w("Search what it knows", "Cari apa yang ejen tahu")}
        </label>
        <input
          id={searchId}
          type="search"
          className="knowledge-search"
          placeholder={w("Search, e.g. parking", "Cari, cth. parkir")}
          value={query}
          maxLength={100}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div
          className="agent-chips knowledge-chips"
          role="group"
          aria-label={w("Show", "Tunjuk")}
        >
          {chips.map((c) => (
            <button
              key={c.id}
              type="button"
              className="agent-chip"
              aria-pressed={filter === c.id}
              onClick={() => {
                setFilter(c.id);
                setAdding(null);
              }}
            >
              {c.label}
            </button>
          ))}
        </div>
        <AddMenu readerOn={readerOn} disabled={locked} onPick={add} />
      </div>
      {waiting && (
        <p className="knowledge-waiting">
          {w(
            "A document you added is waiting for your check.",
            "Dokumen yang anda tambah sedang menunggu semakan anda.",
          )}{" "}
          <button type="button" className="setup-link" onClick={() => setImporting(true)}>
            {w("Check it", "Semak")}
          </button>
        </p>
      )}
      {/* Held while a restore runs (the queue refuses meanwhile). */}
      <fieldset className="agent-lock" disabled={locked}>
        {(filter === "all" || filter === "notes") && (
          <KnowledgeList query={query} reloadKey={added} />
        )}
        <KnowledgeCoreEditor
          agentId={agentId}
          queue={queue}
          reloadKey={`${reloadKey}|${added}`}
          sections={
            filter === "all"
              ? ["facts", "rules", "catalogue"]
              : filter === "facts"
                ? ["facts"]
                : filter === "rules"
                  ? ["rules"]
                  : filter === "prices"
                    ? ["catalogue"]
                    : []
          }
          list={{ query, adding, onDone: () => setAdding(null) }}
        />
      </fieldset>
    </section>
  );
}

// "Add" with its choices; a plain disclosure, so it works by keyboard and
// closes on a pick.
function AddMenu({
  readerOn,
  disabled,
  onPick,
}: {
  readerOn: boolean;
  disabled: boolean;
  onPick: (what: Exclude<Adding, null> | "document") => void;
}) {
  const w = useWords();
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const pick = (what: Exclude<Adding, null> | "document") => {
    setOpen(false);
    onPick(what);
  };
  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [open]);
  return (
    <div className="knowledge-add">
      <button
        type="button"
        className="button button-dark button-small"
        aria-expanded={open}
        aria-controls={menuId}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
      >
        {w("Add", "Tambah")}
      </button>
      {open && (
        <ul id={menuId} className="knowledge-add-menu">
          <li>
            <button type="button" onClick={() => pick("fact")}>
              {w("A fact", "Fakta")}
            </button>
          </li>
          <li>
            <button type="button" onClick={() => pick("rule")}>
              {w("A rule", "Peraturan")}
            </button>
          </li>
          <li>
            <button type="button" onClick={() => pick("prices")}>
              {w("Prices, typed or pasted rows", "Harga, taip atau tampal baris")}
            </button>
          </li>
          {readerOn && (
            <li>
              <button type="button" onClick={() => pick("document")}>
                {w("From a photo, PDF or pasted text", "Daripada foto, PDF atau teks yang ditampal")}
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

// The setup reader's bring and review stages on the agent's import session.
function ImportPanel({
  client,
  agentId,
  onLeave,
  onApplied,
}: {
  client: ReturnType<ReturnType<typeof useCore>["client"]["forImport"]>;
  agentId: string;
  onLeave: () => void;
  onApplied: (agentRevision: number) => void;
}) {
  const core = useCore(),
    w = useWords(),
    { locale } = useExperience();
  const [data, setData] = useState<Loaded>();
  const [error, setError] = useState<unknown>();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    Promise.all([
      client.execute("startImport", { id: agentId }),
      client.execute("packs", {}),
    ])
      .then(([view, packs]) => alive && setData({ view, packs }))
      .catch((e) => alive && setError(e));
    return () => {
      alive = false;
    };
  }, [client, agentId, attempt]);
  if (!data)
    return error ? (
      <div>
        <div className="storage-warning" role="alert">
          {errorText(error, locale === "ms")}
        </div>
        <div className="core-actions">
          <button type="button" className="button secondary-button" onClick={() => setAttempt((v) => v + 1)}>
            {w("Retry", "Cuba lagi")}
          </button>
          <button type="button" className="button secondary-button" onClick={onLeave}>
            {w("Back", "Kembali")}
          </button>
        </div>
      </div>
    ) : (
      <p role="status">{w("Opening…", "Membuka…")}</p>
    );
  return (
    <CoreContext.Provider value={{ ...core, client }}>
      <SetupStages
        initial={data}
        agentId={agentId}
        importMode={{ onLeave, onApplied }}
      />
    </CoreContext.Provider>
  );
}

// The older knowledge items ("Notes"): kept and editable, not addable (new
// text goes in as facts). Hidden when there are none.
function KnowledgeList({ query, reloadKey: added }: { query: string; reloadKey: number }) {
  const { client } = useCore(),
    w = useWords(),
    a = useAction(),
    { agentId, queue, reloadKey } = useAgentPage(),
    r = useResource(
      () => client.execute("knowledge", { id: agentId }),
      agentId + "|" + reloadKey + "|" + added,
    );
  // One write through the page's queue: it gives the agent revision and the
  // idempotency key. A rejection shows in the notice; the form keeps its text.
  const write = (run: (revision: number, key: string) => Promise<Agent>) =>
    a.run(async () => {
      let done = false;
      await queue.push({
        run: async (revision, key) => {
          const v = await run(revision, key);
          done = true;
          return v.revision;
        },
      });
      return done;
    });
  const [item, setItem] = useState<Partial<Knowledge>>({
      kind: "faq",
      name: "",
      content: "",
    }),
    [filename, setFilename] = useState<string>(),
    [fileError, setFileError] = useState(""),
    [readingFile, setReadingFile] = useState(false);
  const needle = query.trim().toLowerCase();
  const shown = (r.data ?? []).filter(
    (k) =>
      !needle ||
      k.name.toLowerCase().includes(needle) ||
      k.content.toLowerCase().includes(needle),
  );
  if (!r.error && (!r.data?.length || (!shown.length && !item.id))) return null;
  return (
    <div className="builder-fields">
      <h3>{w("Notes", "Nota")}</h3>
      <p className="core-hint">
        {w(
          "Written before facts existed. You can edit or remove them; add new things as facts.",
          "Ditulis sebelum fakta wujud. Anda boleh sunting atau buang; tambah perkara baharu sebagai fakta.",
        )}
      </p>
      <Notice error={a.error} />
      <LiveSaved saved={a.saved && !a.error} />
      {r.error ? (
        <Notice error={r.error} />
      ) : (
        shown.map((k) => (
          <article key={k.id} className="core-record">
            <h3>{k.name}</h3>
            <p className="core-clamp">{k.content}</p>
            <div className="core-actions">
              <button
                onClick={() => {
                  setItem(k);
                  setFilename(
                    k.kind === "text-document" ? k.name + ".txt" : undefined,
                  );
                }}
              >
                {w("Edit", "Sunting")}
              </button>
              <button
                disabled={a.busy}
                onClick={async () => {
                  const v = await write((expectedAgentRevision, key) =>
                    client.execute(
                      "deleteKnowledge",
                      { agentId, id: k.id, expectedAgentRevision },
                      key,
                    ),
                  );
                  if (v) await r.reload();
                }}
              >
                {w("Remove", "Buang")}
              </button>
            </div>
          </article>
        ))
      )}
      {item.id && (
      <form
        className="core-form"
        onSubmit={async (e) => {
          e.preventDefault();
          if (readingFile) return;
          const v = await write((expectedAgentRevision, key) =>
            client.execute(
              "saveKnowledge",
              {
                agentId,
                id: item.id,
                expectedAgentRevision,
                kind: item.kind ?? "faq",
                name: item.name ?? "",
                content: item.content ?? "",
                ...(item.kind === "text-document" ? { filename } : {}),
              },
              key,
            ),
          );
          if (v) {
            await r.reload();
            setItem({ kind: "faq", name: "", content: "" });
            setFilename(undefined);
          }
        }}
      >
        <fieldset disabled={a.busy || readingFile}>
          <h4>{w("Edit note", "Sunting nota")}</h4>
          <Field label={w("Type", "Jenis")}>
            <Picker<NonNullable<Knowledge["kind"]>>
              value={item.kind ?? "faq"}
              onChange={(kind) => setItem((v) => ({ ...v, kind }))}
              options={[
                { value: "faq", label: "FAQ" },
                { value: "services", label: w("Services", "Perkhidmatan") },
                { value: "text-document", label: w("Text document", "Dokumen teks") },
              ]}
            />
          </Field>
          {item.kind === "text-document" && (
            <Field
              label={w(
                "Text file (.txt or .md, up to 100 KB)",
                "Fail teks (.txt atau .md, sehingga 100 KB)",
              )}
            >
              <input
                type="file"
                accept=".txt,.md"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  if (file.size > 100000 || !/\.(txt|md)$/i.test(file.name)) {
                    setFileError(
                      w(
                        "Choose a text file under 100 KB.",
                        "Pilih fail teks di bawah 100 KB.",
                      ),
                    );
                    return;
                  }
                  setReadingFile(true);
                  setFileError("");
                  try {
                    const content = await readKnowledgeText(file);
                    setFilename(file.name);
                    setItem((v) => ({ ...v, name: file.name, content }));
                  } catch {
                    setFileError(
                      w(
                        "Could not read this UTF-8 text file. Existing content is unchanged.",
                        "Fail teks UTF-8 ini tidak dapat dibaca. Kandungan asal dikekalkan.",
                      ),
                    );
                  } finally {
                    setReadingFile(false);
                  }
                }}
              />
            </Field>
          )}
          {fileError && <p role="alert">{fileError}</p>}
          <Field label={w("Title", "Tajuk")}>
            <input
              required
              maxLength={120}
              value={item.name}
              onChange={(e) => setItem((v) => ({ ...v, name: e.target.value }))}
            />
          </Field>
          <Field label={w("Content", "Kandungan")}>
            <textarea
              required
              maxLength={100000}
              rows={7}
              value={item.content}
              onChange={(e) =>
                setItem((v) => ({ ...v, content: e.target.value }))
              }
            />
          </Field>
          <div className="core-actions">
            <button className="button button-dark">
              {w("Save note", "Simpan nota")}
            </button>
            <button
              type="button"
              onClick={() => setItem({ kind: "faq", name: "", content: "" })}
            >
              {w("Cancel edit", "Batal suntingan")}
            </button>
          </div>
        </fieldset>
      </form>
      )}
    </div>
  );
}
