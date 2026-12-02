"use client";
import { Picker } from "@/components/picker";
import { HOSTED } from "@/lib/hosted";
import { isResourceUnavailable } from "@/lib/core/client";
import { Suspense, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { useSearchParams } from "next/navigation";
import { ChatCircle, ArrowUpRight } from "@phosphor-icons/react";
import type { SessionDetail } from "../../../packages/contracts/src/agent-test";
import {
  useCore,
  useWords,
  useResource,
  useAction,
  Heading,
  Notice,
  Loading,
} from "./state";
import { Field } from "./field";
import { TestTranscript } from "./test-transcript";
import { ProposalReview } from "./proposal-review";
import { useExperience } from "../experience";
// The voice control (and livekit-client) exists only in the local build. The
// mode is a build-time constant, so the mock bundle drops this import.
const VoiceTest =
  process.env.NEXT_PUBLIC_JOMCALL_MODE === "local" ||
  process.env.NEXT_PUBLIC_JOMCALL_MODE === "hosted"
    ? dynamic(() => import("./voice-test"))
    : null;
// Options for a page that embeds the panel (the guided setup's finish
// stage); the defaults are the test page's own behaviour.
type PanelOptions = {
  // false leaves out the page heading.
  heading?: boolean;
  // "draft" opens on the current draft even when a version is published.
  startOn?: "draft";
  // false ignores a test named in the URL (?testSession=) when opening.
  resume?: boolean;
  // Runs before a test starts (the agent page sends its waiting edits);
  // when given, a draft test reads the draft's revision again afterwards.
  beforeStart?: () => Promise<void>;
};
export function LocalAgentTest({
  heading = true,
  startOn,
  resume = true,
  beforeStart,
}: PanelOptions) {
  const { workspace } = useCore(),
    w = useWords();
  if (workspace.role === "staff")
    return (
      <Heading
        title={w(
          "Agent testing is for workspace managers.",
          "Ujian ejen untuk pengurus ruang kerja.",
        )}
        description={w(
          "Your team can manage appointments from Bookings.",
          "Pasukan anda boleh mengurus janji temu melalui Tempahan.",
        )}
      />
    );
  return (
    <AgentTestManager
      heading={heading}
      startOn={startOn}
      resume={resume}
      beforeStart={beforeStart}
    />
  );
}
// A saved test is kept for 24 hours, so its start is a day before its expiry.
function startedText(expiresAt: string) {
  return new Intl.DateTimeFormat("en-MY", {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "Asia/Kuala_Lumpur",
  }).format(new Date(new Date(expiresAt).getTime() - 24 * 60 * 60 * 1000));
}
function AgentTestManager({
  heading,
  startOn,
  resume,
  beforeStart,
}: Required<Omit<PanelOptions, "startOn" | "beforeStart">> &
  Pick<PanelOptions, "startOn" | "beforeStart">) {
  const { client, workspace, epoch } = useCore(),
    w = useWords(),
    { href } = useExperience(),
    query = useSearchParams(),
    a = useAction();
  const [sessionId, setSession] = useState(
      resume ? (query.get("testSession") ?? "") : "",
    ),
    [source, setSource] = useState<"draft" | "published">(
      startOn ?? (workspace.agent.published_version_id ? "published" : "draft"),
    ),
    [text, setText] = useState(""),
    [detail, setDetail] = useState<SessionDetail>(),
    [error, setError] = useState<unknown>(),
    [tick, setTick] = useState(0),
    [knowledgeQuery, setKnowledgeQuery] = useState(""),
    [inspect, setInspect] = useState(""),
    [voiceLive, setVoiceLive] = useState(false);
  const turnKey = useRef(crypto.randomUUID());
  const conversation = useRef<HTMLElement>(null);
  const readiness = useResource(
    () => client.execute("testReadiness", {}),
    "test-readiness",
  );
  // A hosted model identifies itself as provider:model, never a weight digest.
  const hosted =
    readiness.data?.modelDigest?.startsWith("openrouter:") ?? false;
  const draft = useResource(
    () => client.execute("draft", { id: workspace.agent.id }),
    "test-draft",
  );
  const sessions = useResource(
    () => client.execute("agentTests", {}),
    "test-sessions",
  );
  const knowledge = useResource(
    () =>
      sessionId && inspect
        ? client.execute("testKnowledge", { id: sessionId, query: inspect })
        : Promise.resolve([]),
    "test-knowledge|" + sessionId + "|" + inspect,
  );
  const select = (id: string) => {
    setSession(id);
    setDetail(undefined);
    setError(undefined);
    setText("");
    setInspect("");
    turnKey.current = crypto.randomUUID();
    const url = new URL(location.href);
    id
      ? url.searchParams.set("testSession", id)
      : url.searchParams.delete("testSession");
    history.replaceState(null, "", url);
  };
  useEffect(() => {
    if (!sessionId) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      let running = false;
      try {
        const value = await client.execute("agentTest", { id: sessionId });
        if (alive) {
          setDetail(value);
          setError(undefined);
          running = value.turns.some((t) =>
            ["queued", "running"].includes(t.state),
          );
        }
      } catch (e) {
        if (alive) {
          setError(e);
          if (isResourceUnavailable(e)) {
            setDetail(undefined);
            setInspect("");
          }
        }
      }
      if (alive)
        timer = setTimeout(
          () => void load(),
          running && document.visibilityState === "visible" ? 2000 : 15000,
        );
    };
    void load();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [client, sessionId, epoch, tick]);
  useEffect(() => {
    const focus = () => setTick((v) => v + 1);
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, []);
  useEffect(() => {
    if (
      isResourceUnavailable(a.error) ||
      isResourceUnavailable(knowledge.error)
    ) {
      setError(isResourceUnavailable(a.error) ? a.error : knowledge.error);
      setDetail(undefined);
      setInspect("");
    }
  }, [a.error, knowledge.error]);
  const running = detail?.turns.some((t) =>
    ["queued", "running"].includes(t.state),
  );
  return (
    <>
      {heading && (
        <Heading
          eyebrow={w("Text and voice test", "Ujian teks dan suara")}
          title={w("Test your agent", "Uji ejen anda")}
          description={w(
            "Ask what a customer would ask. See each answer, where it came from and what your agent would do, before a customer does.",
            "Tanya soalan seperti pelanggan. Lihat setiap jawapan, dari mana ia datang dan apa yang ejen akan buat, sebelum pelanggan melihatnya.",
          )}
        >
          <a className="button secondary-button" href={href("/app/agent")}>
            {w("Edit agent", "Sunting ejen")}
            <ArrowUpRight size={16} />
          </a>
        </Heading>
      )}
      <div className="core-test-mode">
        <span>
          <ChatCircle size={18} />
          {w("Text test", "Ujian teks")}
        </span>
        <small>
          {!VoiceTest
            ? w(
                "Voice test is not in this preview",
                "Ujian suara tiada dalam pratonton ini",
              )
            : readiness.data?.voice.configured
              ? w("Voice test available", "Ujian suara tersedia")
              : w("Voice test not set up", "Ujian suara belum disediakan")}
        </small>
        <span className="core-model-state">
          {readiness.data?.available
            ? hosted
              ? w(
                  HOSTED
                    ? "Test messages are answered by our AI provider outside Malaysia"
                    : "Hosted model selected · text leaves this computer",
                  HOSTED
                    ? "Mesej ujian dijawab oleh penyedia AI kami di luar Malaysia"
                    : "Model dihos dipilih · teks keluar dari komputer ini",
                )
              : w(
                  "Local model connected · experimental",
                  "Model setempat disambung · eksperimen",
                )
            : w("Model unavailable", "Model tiada")}
        </span>
      </div>
      <Notice error={a.error ?? error ?? readiness.error ?? draft.error} />
      <div
        className={
          sessionId ? "core-test-layout core-test-open" : "core-test-layout"
        }
      >
        <aside className="core-panel core-test-controls">
          <p className="eyebrow">{w("Test your agent", "Uji ejen anda")}</p>
          <h2>{draft.data?.draft.name ?? w("Your agent", "Ejen anda")}</h2>
          <Field label={w("Which version to test", "Versi yang diuji")}>
            <Picker
              value={source}
              onChange={setSource}
              options={[
                {
                  value: "draft" as const,
                  label: w("Latest changes (draft)", "Perubahan terkini (draf)"),
                },
                ...(workspace.agent.published_version_id
                  ? [
                      {
                        value: "published" as const,
                        label: w(
                          "Live version (published)",
                          "Versi langsung (diterbitkan)",
                        ),
                      },
                    ]
                  : []),
              ]}
            />
          </Field>
          <button
            className="button button-dark"
            disabled={a.busy || !draft.data}
            onClick={async () => {
              const value = await a.run(async () => {
                let revision = draft.data!.revision;
                if (beforeStart) {
                  await beforeStart();
                  if (source !== "published")
                    revision = (
                      await client.execute("draft", { id: workspace.agent.id })
                    ).revision;
                }
                return client.execute("startAgentTest", {
                  agentId: workspace.agent.id,
                  locationId: (
                    workspace.locations.find((l) => l.primary_location) ??
                    workspace.locations[0]
                  ).id,
                  source:
                    source === "published"
                      ? {
                          kind: "published",
                          versionId: workspace.agent.published_version_id!,
                        }
                      : {
                          kind: "draft",
                          expectedRevision: revision,
                        },
                });
              });
              if (value) {
                select(value.id);
                // On a narrow screen the conversation moves above these
                // controls; bring it into view.
                requestAnimationFrame(() =>
                  conversation.current?.scrollIntoView({ block: "start" }),
                );
              }
            }}
          >
            {w("Start new test", "Mulakan ujian baharu")}
          </button>
          <details className="core-test-more">
            <summary>{w("More options", "Pilihan lain")}</summary>
            <Field label={w("Resume a saved test", "Sambung ujian tersimpan")}>
              <Picker
                value={sessionId}
                onChange={select}
                options={[
                  { value: "", label: w("Choose a test", "Pilih ujian") },
                  ...(sessions.data?.map((s) => ({
                    value: s.id,
                    label: `${
                      s.source === "draft"
                        ? w("Draft", "Draf")
                        : w("Published", "Diterbitkan")
                    } · ${startedText(s.expires_at)}`,
                  })) ?? []),
                ]}
              />
            </Field>
            <Notice error={sessions.error} />
            {detail && (
              <>
                <dl className="core-test-facts">
                  <dt>{w("This test uses", "Ujian ini menggunakan")}</dt>
                  <dd>
                    {detail.source === "draft"
                      ? w(
                          "Your changes as they were when it started",
                          "Perubahan anda seperti semasa ujian bermula",
                        )
                      : w("The published version", "Versi yang diterbitkan")}
                  </dd>
                  <dt>{w("Kept until", "Disimpan hingga")}</dt>
                  <dd>
                    {new Intl.DateTimeFormat("en-MY", {
                      dateStyle: "medium",
                      timeStyle: "short",
                      timeZone: "Asia/Kuala_Lumpur",
                    }).format(new Date(detail.expires_at))}
                  </dd>
                </dl>
                <form
                  className="core-form"
                  onSubmit={(e) => {
                    e.preventDefault();
                    setInspect(knowledgeQuery);
                  }}
                >
                  <Field label={w("Inspect knowledge", "Semak pengetahuan")}>
                    <input
                      required
                      maxLength={200}
                      value={knowledgeQuery}
                      onChange={(e) => setKnowledgeQuery(e.target.value)}
                    />
                  </Field>
                  <button className="button secondary-button">
                    {w("Find sources", "Cari sumber")}
                  </button>
                </form>
                <Notice error={knowledge.error} />
                {inspect && (
                  <div>
                    {knowledge.data?.length ? (
                      knowledge.data.map((h) => (
                        <details key={h.sourceId} className="core-tool-trace">
                          <summary>{h.title}</summary>
                          <p>{h.excerpt}</p>
                          <small>{h.sourceId}</small>
                        </details>
                      ))
                    ) : (
                      <p>
                        {w(
                          "No matching source. Add business knowledge or ask your team.",
                          "Tiada sumber sepadan. Tambah pengetahuan atau tanya pasukan anda.",
                        )}
                      </p>
                    )}
                  </div>
                )}
                <button
                  className="core-back"
                  disabled={a.busy}
                  onClick={async () => {
                    if (
                      !confirm(
                        w(
                          "Delete this saved test and its transcript? Applied appointments remain in your calendar.",
                          "Padam ujian tersimpan dan transkrip ini? Janji temu yang telah dibuat kekal dalam kalendar.",
                        ),
                      )
                    )
                      return;
                    const result = await a.run(() =>
                      client.execute("deleteAgentTest", {
                        id: detail.id,
                        expectedRevision: detail.revision,
                      }),
                    );
                    if (result) select("");
                  }}
                >
                  {w("Delete saved test", "Padam ujian tersimpan")}
                </button>
                <p className="core-test-technical">
                  {w("For support", "Untuk sokongan")}:{" "}
                  {detail.snapshot_hash.slice(0, 12)} ·{" "}
                  {(detail.model_digest?.startsWith("openrouter:")
                    ? detail.model_digest.slice(11)
                    : detail.model_digest?.slice(0, 12)) ?? "…"}
                </p>
              </>
            )}
          </details>
          <p>
            {w(
              "Saved for 24 hours. The microphone is used only for a voice test you start. No external messages or live calls.",
              "Disimpan selama 24 jam. Mikrofon hanya digunakan untuk ujian suara yang anda mulakan. Tiada mesej luar atau panggilan langsung.",
            )}
          </p>
        </aside>
        <section
          className="core-panel core-test-conversation"
          ref={conversation}
        >
          {!sessionId ? (
            <div className="core-empty core-test-welcome">
              <ChatCircle size={48} weight="light" />
              <h2>
                {w("Meet your front desk.", "Kenali kaunter hadapan anda.")}
              </h2>
              <p>
                {w(
                  "Press Start new test, then ask what a customer would ask. A test uses your agent as it was when the test started.",
                  "Tekan Mulakan ujian baharu, kemudian tanya soalan seperti pelanggan. Ujian menggunakan ejen anda seperti semasa ujian bermula.",
                )}
              </p>
            </div>
          ) : !detail ? (
            <Loading error={error} />
          ) : (
            <>
              <TestTranscript
                session={detail}
                busy={a.busy}
                onCancel={(id, revision) =>
                  void a.run(() =>
                    client.execute("cancelTestTurn", {
                      sessionId,
                      id,
                      expectedRevision: revision,
                    }),
                  )
                }
                onRetry={(id, revision) =>
                  void a.run(() =>
                    client.execute("retryTestTurn", {
                      sessionId,
                      id,
                      expectedRevision: revision,
                    }),
                  )
                }
              />
              {detail.proposals.map((p) => (
                <ProposalReview
                  key={p.id}
                  proposal={p}
                  sessionId={sessionId}
                  locationId={detail.location_id}
                  contactId={detail.contact_id}
                  ready={detail.turns.some(
                    (t) =>
                      t.id === p.turn_id &&
                      t.attempt === p.attempt &&
                      t.state === "completed",
                  )}
                />
              ))}
              <form
                className="core-test-composer"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const result = await a.run(() =>
                    client.execute("submitTestTurn", {
                      id: sessionId,
                      text,
                      expectedSessionRevision: detail.revision,
                      clientTurnId: turnKey.current,
                    }),
                  );
                  if (result) {
                    setText("");
                    turnKey.current = crypto.randomUUID();
                    setTick((v) => v + 1);
                  }
                }}
              >
                <Field
                  label={w(
                    "Ask as a customer would",
                    "Tanya seperti pelanggan",
                  )}
                >
                  <textarea
                    rows={3}
                    required
                    maxLength={4000}
                    value={text}
                    onChange={(e) => {
                      setText(e.target.value);
                      turnKey.current = crypto.randomUUID();
                    }}
                    disabled={running || a.busy || voiceLive}
                  />
                </Field>
                <div className="core-actions">
                  <small>
                    {readiness.data?.available
                      ? hosted
                        ? w(
                            "Your question and matching knowledge are sent to a hosted model through OpenRouter, outside Malaysia. Do not enter real customer data.",
                            "Soalan anda dan pengetahuan yang sepadan dihantar kepada model dihos melalui OpenRouter, di luar Malaysia. Jangan masukkan data pelanggan sebenar.",
                          )
                        : w(
                            "Runs on this computer",
                            "Berjalan pada komputer ini",
                          )
                      : w(
                          "Set up a model to send a question. Knowledge inspection still works.",
                          "Sediakan model untuk menghantar soalan. Semakan pengetahuan masih tersedia.",
                        )}
                  </small>
                  <button
                    className="button button-dark"
                    disabled={
                      running ||
                      a.busy ||
                      voiceLive ||
                      !readiness.data?.available ||
                      !text.trim() ||
                      detail.turns.length >= 20
                    }
                  >
                    {w("Send question", "Hantar soalan")}
                  </button>
                </div>
              </form>
              {VoiceTest && (
                <Suspense fallback={null}>
                  <VoiceTest
                    detail={detail}
                    voice={readiness.data?.voice}
                    onChanged={() => setTick((v) => v + 1)}
                    onUnavailable={(e) => {
                      setError(e);
                      setDetail(undefined);
                      setInspect("");
                    }}
                    onLive={setVoiceLive}
                  />
                </Suspense>
              )}
            </>
          )}
        </section>
      </div>
    </>
  );
}
