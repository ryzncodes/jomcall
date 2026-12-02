"use client";
// The hosted admin (/admin) for platform operators. Design:
// docs/superpowers/specs/2026-12-03-hosted-admin-design.md
// No call content is ever fetched here: the admin API returns counts, plans,
// wallets, numbers and masked caller numbers only.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { NotFoundBody } from "@/components/not-found-body";
import { klDate, klDateTime, minutes, rm } from "@/lib/admin-format";
import { THEME_KEY } from "@/lib/theme-key";
import { words as w } from "./words";

type Status = { email: string; aal: string | null; reauth: boolean; factor: "verified" | "none" };
type Tab = keyof typeof w.tabs;
class AdminError extends Error {
  constructor(readonly code: string, readonly status: number) {
    super(code);
  }
}

async function csrf() {
  const r = await fetch("/api/auth/csrf", { credentials: "same-origin", cache: "no-store" });
  return ((await r.json()).data?.token ?? "") as string;
}
async function decode(r: Response) {
  let body: { ok?: boolean; data?: unknown; error?: { code?: string } } | null = null;
  try {
    body = await r.json();
  } catch {
    throw new AdminError("PROXY", r.status);
  }
  if (!r.ok || !body?.ok) throw new AdminError(body?.error?.code ?? "REQUEST_FAILED", r.status);
  return body.data;
}
// One refresh of an expired session, then the request again.
async function call<T>(path: string, init?: { body: unknown }): Promise<T> {
  const send = async () =>
    fetch("/api/v1/admin" + path, {
      credentials: "same-origin",
      cache: "no-store",
      ...(init
        ? {
            method: "POST",
            headers: { "content-type": "application/json", "x-csrf-token": await csrf() },
            body: JSON.stringify(init.body),
          }
        : {}),
    });
  let r = await send();
  if (r.status === 401) {
    const refreshed = await fetch("/api/auth/refresh", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": await csrf() },
      body: "{}",
    });
    if (refreshed.ok) r = await send();
  }
  return (await decode(r)) as T;
}

function useLoad<T>(path: string | null) {
  const [state, setState] = useState<{ data?: T; error?: AdminError; loading: boolean }>({ loading: true });
  const load = useCallback(() => {
    if (!path) return;
    setState((s) => ({ ...s, loading: true, error: undefined }));
    call<T>(path).then(
      (data) => setState({ data, loading: false }),
      (error) => setState({ error, loading: false }),
    );
  }, [path]);
  useEffect(load, [load]);
  return { ...state, reload: load };
}

function Loaded<T>({ s, children }: { s: { data?: T; error?: AdminError; loading: boolean; reload: () => void }; children: (d: T) => ReactNode }) {
  if (s.error)
    return (
      <div className="padm-notice" role="alert">
        <p>{w.failed}</p>
        <button className="button" onClick={s.reload}>
          {w.retry}
        </button>
      </div>
    );
  if (!s.data) return <p className="padm-muted" aria-busy="true">{w.loading}</p>;
  return <>{children(s.data)}</>;
}

// The admin page has no app shell, so it picks its theme itself: a valid
// `?theme`, then the choice stored by the public pages, then the system's.
function useTheme() {
  useEffect(() => {
    let t = /(?:^|[?&])theme=(light|dark)(?:&|$)/.exec(window.location.search)?.[1] ?? null;
    if (!t) {
      try {
        const v = window.localStorage.getItem(THEME_KEY);
        if (v === "light" || v === "dark") t = v;
      } catch {}
    }
    if (!t) t = window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    document.documentElement.dataset.theme = t;
    document.documentElement.style.colorScheme = t;
  }, []);
}

export function AdminApp() {
  useTheme();
  const [status, setStatus] = useState<Status | null>(null);
  const [gone, setGone] = useState(false);
  const [error, setError] = useState(false);
  const load = useCallback(() => {
    setError(false);
    call<Status>("/status").then(setStatus, (e: AdminError) =>
      [401, 403, 404].includes(e.status) ? setGone(true) : setError(true),
    );
  }, []);
  useEffect(load, [load]);
  if (gone) return <NotFoundBody />;
  if (error)
    return (
      <main className="padm-main">
        <div className="padm-notice" role="alert">
          <p>{w.failed}</p>
          <button className="button" onClick={load}>{w.retry}</button>
        </div>
      </main>
    );
  if (!status) return <main className="padm-main"><p className="padm-muted" aria-busy="true">{w.loading}</p></main>;
  if (status.reauth) return <Reauth />;
  if (status.aal !== "aal2") return <Factor status={status} onDone={load} />;
  return <Admin status={status} />;
}

function Reauth() {
  const signOut = async () => {
    await fetch("/api/auth/logout", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": await csrf() },
      body: "{}",
    });
    window.location.assign("/login");
  };
  return (
    <main className="padm-main padm-narrow">
      <h1>{w.reauth.title}</h1>
      <p>{w.reauth.body}</p>
      <button className="button button-dark" onClick={signOut}>{w.reauth.action}</button>
    </main>
  );
}

function Factor({ status, onDone }: { status: Status; onDone: () => void }) {
  const [enroll, setEnroll] = useState<{ factorId: string; qrCode: string; secret: string } | null>(null);
  const [code, setCode] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const needsEnroll = status.factor !== "verified";
  const start = async () => {
    setBusy(true);
    setMessage("");
    try {
      setEnroll(await call("/mfa/enroll", { body: {} }));
    } catch (e) {
      setMessage((e as AdminError).code === "FACTOR_EXISTS" ? w.mfa.exists : w.failed);
    } finally {
      setBusy(false);
    }
  };
  const verify = async (event: React.FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      await call("/mfa/verify", { body: enroll ? { code, factorId: enroll.factorId } : { code } });
      onDone();
    } catch (e) {
      setMessage((e as AdminError).code === "INVALID_CODE" || (e as AdminError).status === 422 ? w.mfa.invalid : w.failed);
      setCode("");
    } finally {
      setBusy(false);
    }
  };
  const form = (
    <form className="padm-code" onSubmit={verify}>
      <label>
        {w.mfa.codeLabel}
        <input
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]{6}"
          maxLength={6}
          required
          value={code}
          onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
        />
      </label>
      <button className="button button-dark" disabled={busy || code.length !== 6}>{w.mfa.verify}</button>
    </form>
  );
  return (
    <main className="padm-main padm-narrow">
      <h1>{needsEnroll ? w.mfa.enrollTitle : w.mfa.verifyTitle}</h1>
      <p className="padm-muted">{status.email}</p>
      {needsEnroll ? (
        <>
          <p>{w.mfa.enrollBody}</p>
          {enroll ? (
            <>
              {/* Supabase returns the QR code as an SVG data URI. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img className="padm-qr" src={enroll.qrCode} alt="" width={200} height={200} />
              <p className="padm-muted">{w.mfa.secretLabel}</p>
              <code className="padm-secret">{enroll.secret}</code>
              {form}
            </>
          ) : (
            <button className="button button-dark" onClick={start} disabled={busy}>{w.mfa.enrollStart}</button>
          )}
        </>
      ) : (
        <>
          <p>{w.mfa.verifyBody}</p>
          {form}
        </>
      )}
      {message && <p className="padm-error" role="alert">{message}</p>}
    </main>
  );
}

function Admin({ status }: { status: Status }) {
  const [tab, setTab] = useState<Tab>("overview");
  useEffect(() => {
    // Follow the address: a pasted link, or the hash edited by hand.
    const follow = () => {
      const fromHash = window.location.hash.slice(1) as Tab;
      if (fromHash in w.tabs) setTab(fromHash);
    };
    follow();
    window.addEventListener("hashchange", follow);
    return () => window.removeEventListener("hashchange", follow);
  }, []);
  useEffect(() => {
    // On a phone the tab strip scrolls: keep the chosen tab in sight.
    document
      .querySelector('.padm-tabs [aria-pressed="true"]')
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [tab]);
  const pick = (t: Tab) => {
    setTab(t);
    history.replaceState(null, "", "#" + t);
  };
  return (
    <main className="padm-main">
      <header className="padm-head">
        <div>
          <h1>{w.title}</h1>
          <p className="padm-muted">{w.intro}</p>
        </div>
        <span className="padm-who">{status.email}</span>
      </header>
      <nav className="padm-tabs" aria-label={w.title}>
        {(Object.keys(w.tabs) as Tab[]).map((t) => (
          <button key={t} aria-pressed={tab === t} onClick={() => pick(t)}>
            {w.tabs[t]}
          </button>
        ))}
      </nav>
      {tab === "overview" && <Overview go={pick} />}
      {tab === "workspaces" && <Workspaces />}
      {tab === "numbers" && <Numbers />}
      {tab === "signals" && <Signals />}
      {tab === "usage" && <Usage />}
      {tab === "audit" && <Audit />}
    </main>
  );
}

type OverviewData = Record<
  "workspaces" | "paidPlans" | "callsPaused" | "callsToday" | "refusedToday" | "openNumberRequests" | "pendingBills",
  number
> & { asOf: string };
function Overview({ go }: { go: (t: Tab) => void }) {
  const s = useLoad<OverviewData>("/overview");
  const tiles: [keyof typeof w.overview, Tab][] = [
    ["workspaces", "workspaces"],
    ["paidPlans", "workspaces"],
    ["callsToday", "usage"],
    ["refusedToday", "signals"],
    ["openNumberRequests", "numbers"],
    ["pendingBills", "signals"],
    ["callsPaused", "signals"],
  ];
  return (
    <Loaded s={s}>
      {(d) => (
        <>
          <div className="padm-tiles">
            {tiles.map(([k, t]) => (
              <button key={k} className="padm-tile" onClick={() => go(t)}>
                <span>{w.overview[k]}</span>
                <strong>{d[k as keyof OverviewData]}</strong>
              </button>
            ))}
          </div>
          <p className="padm-muted">
            {w.overview.asOf} {klDateTime(d.asOf)}
          </p>
        </>
      )}
    </Loaded>
  );
}

type Tenant = {
  id: string;
  name: string;
  businessType: string;
  createdAt: string;
  callsPausedAt: string | null;
  plan: string | null;
  pendingPlan: string | null;
  period: { state: string; startsAt: string; endsAt: string; feeSen: number; graceUntil: string | null } | null;
  wallet: { balanceSen: number; state: string };
  numbers: string[];
  numberRequest: { id: string; area: string; createdAt: string } | null;
  members: number;
  calls7d: number;
  refused7d: number;
};
type TenantDetail = Tenant & {
  owners: string[];
  ledger: { kind: string; amountSen: number; reason: string | null; at: string }[];
  refusals7d: Record<string, number>;
};

function Workspaces() {
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  useEffect(() => {
    const t = setTimeout(() => setQuery(q.trim()), 300);
    return () => clearTimeout(t);
  }, [q]);
  const s = useLoad<Tenant[]>("/tenants?q=" + encodeURIComponent(query));
  if (open) return <WorkspaceDetail id={open} back={() => setOpen(null)} />;
  return (
    <>
      <label className="padm-search">
        <span className="sr-only">{w.workspaces.search}</span>
        <input type="search" placeholder={w.workspaces.search} value={q} onChange={(e) => setQ(e.target.value)} maxLength={100} />
      </label>
      <Loaded s={s}>
        {(list) =>
          list.length === 0 ? (
            <p className="padm-muted">{w.workspaces.none}</p>
          ) : (
            <ul className="padm-list">
              {list.map((t) => (
                <li key={t.id}>
                  <button className="padm-row" onClick={() => setOpen(t.id)}>
                    <span className="padm-row-title">
                      <strong>{t.name}</strong>
                      {t.callsPausedAt && <span className="padm-chip padm-chip-warn">{w.workspaces.paused}</span>}
                      {t.numberRequest && <span className="padm-chip">{w.workspaces.requestOpen}</span>}
                    </span>
                    <span className="padm-row-facts">
                      <span>{t.plan ?? w.workspaces.noPlan}</span>
                      <span>
                        {rm(t.wallet.balanceSen)} · {w.walletStates[t.wallet.state] ?? t.wallet.state}
                      </span>
                      <span>{t.numbers.length ? t.numbers.join(", ") : w.workspaces.noNumbers}</span>
                      <span>
                        {w.workspaces.calls7d}: {t.calls7d} · {w.workspaces.refused7d}: {t.refused7d}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )
        }
      </Loaded>
    </>
  );
}

function WorkspaceDetail({ id, back }: { id: string; back: () => void }) {
  const s = useLoad<TenantDetail>("/tenants/" + id);
  return (
    <>
      <button className="padm-back" onClick={back}>
        ← {w.workspaces.back}
      </button>
      <Loaded s={s}>
        {(t) => (
          <article className="padm-detail">
            <h2>{t.name}</h2>
            <p className="padm-muted padm-id">{t.id}</p>
            {t.callsPausedAt && (
              <p className="padm-chip padm-chip-warn">
                {w.workspaces.paused} · {klDateTime(t.callsPausedAt)}
              </p>
            )}
            <dl className="padm-facts">
              <Fact k={w.workspaces.plan}>
                {t.plan ?? w.workspaces.noPlan}
                {t.pendingPlan && ` (${w.workspaces.pending} ${t.pendingPlan})`}
              </Fact>
              <Fact k={w.workspaces.period}>
                {t.period
                  ? `${w.periodStates[t.period.state] ?? t.period.state} · ${klDate(t.period.startsAt)} – ${klDate(t.period.endsAt)} · ${rm(t.period.feeSen)}`
                  : "—"}
              </Fact>
              <Fact k={w.workspaces.wallet}>
                {rm(t.wallet.balanceSen)} · {w.walletStates[t.wallet.state] ?? t.wallet.state}
              </Fact>
              <Fact k={w.workspaces.numbers}>{t.numbers.length ? t.numbers.join(", ") : w.workspaces.noNumbers}</Fact>
              {t.numberRequest && (
                <Fact k={w.workspaces.requestOpen}>
                  {t.numberRequest.area} · {klDateTime(t.numberRequest.createdAt)}
                </Fact>
              )}
              <Fact k={w.workspaces.owners}>{t.owners.join(", ") || "—"}</Fact>
              <Fact k={w.workspaces.members}>{t.members}</Fact>
              <Fact k={w.workspaces.created}>{klDate(t.createdAt)}</Fact>
            </dl>
            <Actions t={t} done={s.reload} />
            <h3>{w.workspaces.refusals}</h3>
            {Object.keys(t.refusals7d).length === 0 ? (
              <p className="padm-muted">{w.workspaces.noRefusals}</p>
            ) : (
              <ul className="padm-plain">
                {Object.entries(t.refusals7d).map(([r, n]) => (
                  <li key={r}>
                    {w.reasons[r] ?? r}: <strong>{n}</strong>
                  </li>
                ))}
              </ul>
            )}
            <h3>{w.workspaces.ledger}</h3>
            {t.ledger.length === 0 ? (
              <p className="padm-muted">{w.workspaces.noLedger}</p>
            ) : (
              <ul className="padm-plain">
                {t.ledger.map((l, i) => (
                  <li key={i}>
                    <span>{klDateTime(l.at)}</span> · {l.kind} · <strong>{rm(l.amountSen)}</strong>
                    {l.reason && <span className="padm-muted"> · {l.reason}</span>}
                  </li>
                ))}
              </ul>
            )}
            <p className="padm-muted">{w.workspaces.viewedNote}</p>
          </article>
        )}
      </Loaded>
    </>
  );
}

// Write actions (owner, Q2): assign a bought number, pause or resume calls.
// Each asks once more before it runs, and each is audited by the database.
type AssignResult =
  | { outcome: "assigned" | "reactivated" | "unchanged"; numberId: string }
  | { outcome: "refused"; code: string; plan?: string; phoneNumbers?: number; activeNumbers?: number };
function Actions({ t, done }: { t: TenantDetail; done: () => void }) {
  const a = w.actionsForm;
  const [e164, setE164] = useState("");
  const [label, setLabel] = useState("");
  const [reason, setReason] = useState("");
  const [confirm, setConfirm] = useState<"assign" | "pause" | "resume" | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const paused = Boolean(t.callsPausedAt);
  const number = e164.replace(/[\s-]/g, "");
  const validNumber = /^\+[1-9][0-9]{6,14}$/.test(number);
  const run = async (kind: "assign" | "pause" | "resume") => {
    setBusy(true);
    setMessage(null);
    try {
      if (kind === "assign") {
        const r = await call<AssignResult>(`/tenants/${t.id}/number`, { body: { e164: number, label } });
        if (r.outcome === "refused") setMessage(a.refused[r.code] ?? a.failed);
        else {
          setMessage(a.assigned[r.outcome]);
          setE164("");
          setLabel("");
          done();
        }
      } else {
        await call(`/tenants/${t.id}/calls`, { body: kind === "pause" ? { paused: true, reason } : { paused: false } });
        setMessage(kind === "pause" ? a.pausedDone : a.resumedDone);
        setReason("");
        done();
      }
    } catch (e) {
      setMessage((e as AdminError).status === 422 ? a.invalid : a.failed);
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };
  const ask = (kind: "assign" | "pause" | "resume", text: string) =>
    confirm === kind && (
      <div className="padm-confirm" role="group" aria-label={text}>
        <p>{text}</p>
        <button className="button button-dark" onClick={() => run(kind)} disabled={busy}>
          {a.yes}
        </button>{" "}
        <button className="button" onClick={() => setConfirm(null)} disabled={busy}>
          {a.no}
        </button>
      </div>
    );
  return (
    <section className="padm-actions" aria-label={a.title}>
      <h3>{a.title}</h3>
      {message && (
        <p className="padm-notice" role="status">
          {message}
        </p>
      )}
      <h4>{a.assignTitle}</h4>
      <p className="padm-muted">{a.assignBody}</p>
      <label className="padm-field">
        <span>{a.number}</span>
        <input inputMode="tel" autoComplete="off" value={e164} onChange={(e) => setE164(e.target.value)} placeholder="+604…" maxLength={20} />
      </label>
      <label className="padm-field">
        <span>{a.label}</span>
        <input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={80} />
      </label>
      {confirm !== "assign" && (
        <button className="button" disabled={!validNumber || busy} onClick={() => setConfirm("assign")}>
          {a.assign}
        </button>
      )}
      {ask("assign", a.assignConfirm(number, t.name))}
      <h4>{paused ? a.resumeTitle : a.pauseTitle}</h4>
      <p className="padm-muted">{paused ? a.resumeBody : a.pauseBody}</p>
      {paused ? (
        confirm !== "resume" && (
          <button className="button" disabled={busy} onClick={() => setConfirm("resume")}>
            {a.resume}
          </button>
        )
      ) : (
        <>
          <label className="padm-field">
            <span>{a.reason}</span>
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />
          </label>
          {confirm !== "pause" && (
            <button className="button" disabled={reason.trim().length < 2 || busy} onClick={() => setConfirm("pause")}>
              {a.pause}
            </button>
          )}
        </>
      )}
      {ask("pause", a.pauseConfirm(t.name))}
      {ask("resume", a.resumeConfirm(t.name))}
    </section>
  );
}

function Fact({ k, children }: { k: string; children: ReactNode }) {
  return (
    <div>
      <dt>{k}</dt>
      <dd>{children}</dd>
    </div>
  );
}

type NumbersData = {
  numbers: { id: string; e164: string; label: string; active: boolean; orgName: string; createdAt: string }[];
  requests: { id: string; orgName: string; area: string; createdAt: string; plan: string | null }[];
};
function Numbers() {
  const s = useLoad<NumbersData>("/numbers");
  return (
    <Loaded s={s}>
      {(d) => (
        <>
          <h2>{w.numbers.requests}</h2>
          {d.requests.length === 0 ? (
            <p className="padm-muted">{w.numbers.noRequests}</p>
          ) : (
            <ul className="padm-plain">
              {d.requests.map((r) => (
                <li key={r.id}>
                  <strong>{r.orgName}</strong> · {r.plan ?? w.workspaces.noPlan} · {w.numbers.area}: {r.area} ·{" "}
                  {w.numbers.waiting} {klDateTime(r.createdAt)}
                </li>
              ))}
            </ul>
          )}
          <h2>{w.numbers.numbers}</h2>
          {d.numbers.length === 0 ? (
            <p className="padm-muted">{w.numbers.none}</p>
          ) : (
            <ul className="padm-plain">
              {d.numbers.map((n) => (
                <li key={n.id}>
                  <strong className="padm-mono">{n.e164}</strong> · {n.orgName}
                  {n.label && ` · ${n.label}`}
                  {!n.active && <span className="padm-chip">{w.numbers.off}</span>}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </Loaded>
  );
}

type SignalsData = {
  days: number;
  refusals: { reason: string; count: number; last24h: number }[];
  byWorkspace: { orgId: string; orgName: string; count: number; reasons: string[] }[];
  callerLimit: CallerLimitRow[];
  linesBusyByDay: { day: string; count: number }[];
  pendingCallBills: number;
  pendingWhatsappBills: number;
  billingCheckFailed: number;
  noticesFailed: number;
  callsPaused: { orgId: string; orgName: string; since: string }[];
};
type CallerLimitRow = { orgId: string; orgName: string; caller: string; count: number; lastAt: string; ref: string };
// One caller over the hourly limit. The full number is fetched one row per
// click (owner, Q4), kept only in this row's memory, and each reveal is
// audited by the database. It is never put in the address or logged.
function CallerLimit({ row }: { row: CallerLimitRow }) {
  const [full, setFull] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const reveal = async () => {
    setBusy(true);
    setFailed(false);
    try {
      setFull((await call<{ caller: string }>("/signals/unmask", { body: { ref: row.ref } })).caller);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <li>
      <span className="padm-mono">{full ?? row.caller}</span> · {row.orgName} · <strong>{row.count}</strong> ·{" "}
      <span className="padm-muted">{klDateTime(row.lastAt)}</span>{" "}
      {full ? (
        <button className="padm-link" onClick={() => setFull(null)}>
          {w.signals.hide}
        </button>
      ) : (
        <button className="padm-link" onClick={reveal} disabled={busy}>
          {w.signals.reveal}
        </button>
      )}
      {failed && (
        <span className="padm-muted" role="alert">
          {" "}
          {w.signals.revealFailed}
        </span>
      )}
    </li>
  );
}
function Range({ value, options, onChange }: { value: number; options: number[]; onChange: (n: number) => void }) {
  return (
    <div className="padm-range" role="group" aria-label={w.signals.range}>
      <span>{w.signals.range}</span>
      {options.map((n) => (
        <button key={n} aria-pressed={value === n} onClick={() => onChange(n)}>
          {n} {n === 1 ? w.signals.day : w.signals.days}
        </button>
      ))}
    </div>
  );
}
function Signals() {
  const [days, setDays] = useState(7);
  const s = useLoad<SignalsData>("/signals?days=" + days);
  return (
    <>
      <Range value={days} options={[1, 7, 30]} onChange={setDays} />
      <Loaded s={s}>
        {(d) => (
          <>
            <h2>{w.signals.refusals}</h2>
            {d.refusals.length === 0 ? (
              <p className="padm-muted">{w.signals.noRefusals}</p>
            ) : (
              <ul className="padm-plain">
                {d.refusals.map((r) => (
                  <li key={r.reason}>
                    {w.reasons[r.reason] ?? r.reason}: <strong>{r.count}</strong>{" "}
                    <span className="padm-muted">
                      ({r.last24h} {w.signals.last24h})
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {d.byWorkspace.length > 0 && (
              <>
                <h2>{w.signals.byWorkspace}</h2>
                <ul className="padm-plain">
                  {d.byWorkspace.map((r) => (
                    <li key={r.orgId}>
                      <strong>{r.orgName}</strong>: {r.count} ·{" "}
                      <span className="padm-muted">{r.reasons.map((x) => w.reasons[x] ?? x).join(", ")}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
            <h2>{w.signals.callerLimit}</h2>
            {d.callerLimit.length > 0 && <p className="padm-muted">{w.signals.revealNote}</p>}
            {d.callerLimit.length === 0 ? (
              <p className="padm-muted">{w.signals.noCallerLimit}</p>
            ) : (
              <ul className="padm-plain">
                {d.callerLimit.map((r) => (
                  <CallerLimit key={r.ref} row={r} />
                ))}
              </ul>
            )}
            <h2>{w.signals.linesBusy}</h2>
            {d.linesBusyByDay.length === 0 ? (
              <p className="padm-muted">{w.signals.noLinesBusy}</p>
            ) : (
              <ul className="padm-plain">
                {d.linesBusyByDay.map((r) => (
                  <li key={r.day}>
                    {klDate(r.day)}: <strong>{r.count}</strong>
                  </li>
                ))}
              </ul>
            )}
            <h2>{w.signals.health}</h2>
            <dl className="padm-facts">
              <Fact k={w.signals.pendingCallBills}>{d.pendingCallBills}</Fact>
              <Fact k={w.signals.pendingWhatsappBills}>{d.pendingWhatsappBills}</Fact>
              <Fact k={w.signals.billingCheckFailed}>{d.billingCheckFailed}</Fact>
              <Fact k={w.signals.noticesFailed}>{d.noticesFailed}</Fact>
            </dl>
            <h2>{w.signals.paused}</h2>
            {d.callsPaused.length === 0 ? (
              <p className="padm-muted">{w.signals.noPaused}</p>
            ) : (
              <ul className="padm-plain">
                {d.callsPaused.map((r) => (
                  <li key={r.orgId}>
                    <strong>{r.orgName}</strong> · {klDateTime(r.since)}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </Loaded>
    </>
  );
}

type UsageDay = {
  day: string;
  callsAnswered: number;
  callsRefused: number;
  billedSeconds: number;
  whatsappWindows: number;
  planFeesSen: number;
  topupsSen: number;
};
type UsageData = {
  days: number;
  byDay: UsageDay[];
  topWorkspaces: { orgId: string; orgName: string; billedSeconds: number; calls: number }[];
};
function Usage() {
  const [days, setDays] = useState(30);
  const s = useLoad<UsageData>("/usage?days=" + days);
  return (
    <>
      <Range value={days} options={[7, 30, 90]} onChange={setDays} />
      <Loaded s={s}>
        {(d) => {
          const sum = (k: keyof UsageDay) => d.byDay.reduce((n, r) => n + (r[k] as number), 0);
          const rows = [...d.byDay].reverse();
          return (
            <>
              <h2>{w.usage.totals}</h2>
              <dl className="padm-facts">
                <Fact k={w.usage.answered}>{sum("callsAnswered")}</Fact>
                <Fact k={w.usage.refused}>{sum("callsRefused")}</Fact>
                <Fact k={w.usage.minutes}>{minutes(sum("billedSeconds"))}</Fact>
                <Fact k={w.usage.whatsapp}>{sum("whatsappWindows")}</Fact>
                <Fact k={w.usage.fees}>{rm(sum("planFeesSen"))}</Fact>
                <Fact k={w.usage.topups}>{rm(sum("topupsSen"))}</Fact>
              </dl>
              <h2>{w.usage.top}</h2>
              {d.topWorkspaces.length === 0 ? (
                <p className="padm-muted">{w.usage.none}</p>
              ) : (
                <ul className="padm-plain">
                  {d.topWorkspaces.map((r) => (
                    <li key={r.orgId}>
                      <strong>{r.orgName}</strong>: {minutes(r.billedSeconds)} {w.usage.min} · {r.calls} {r.calls === 1 ? w.usage.call : w.usage.calls}
                    </li>
                  ))}
                </ul>
              )}
              <h2>{w.usage.byDay}</h2>
              <div className="padm-table-wrap">
                <table className="padm-table">
                  <thead>
                    <tr>
                      <th scope="col">{w.usage.day}</th>
                      <th scope="col">{w.usage.answered}</th>
                      <th scope="col">{w.usage.refused}</th>
                      <th scope="col">{w.usage.minutes}</th>
                      <th scope="col">{w.usage.whatsapp}</th>
                      <th scope="col">{w.usage.fees}</th>
                      <th scope="col">{w.usage.topups}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.day}>
                        <th scope="row">{klDate(r.day)}</th>
                        <td>{r.callsAnswered}</td>
                        <td>{r.callsRefused}</td>
                        <td>{minutes(r.billedSeconds)}</td>
                        <td>{r.whatsappWindows}</td>
                        <td>{rm(r.planFeesSen)}</td>
                        <td>{rm(r.topupsSen)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          );
        }}
      </Loaded>
    </>
  );
}

type AuditRow = {
  id: string;
  at: string;
  operator: string;
  action: string;
  orgName: string | null;
  metadata: Record<string, unknown>;
};
function Audit() {
  const [before, setBefore] = useState<string | null>(null);
  const [rows, setRows] = useState<AuditRow[]>([]);
  const s = useLoad<AuditRow[]>("/audit" + (before ? "?before=" + encodeURIComponent(before) : ""));
  useEffect(() => {
    if (s.data) setRows((r) => (before ? [...r, ...s.data!] : s.data!));
  }, [s.data, before]);
  return (
    <Loaded s={{ ...s, data: s.data ? rows : undefined }}>
      {(list) =>
        list.length === 0 ? (
          <p className="padm-muted">{w.audit.none}</p>
        ) : (
          <>
            <ul className="padm-plain">
              {list.map((r) => (
                <li key={r.id}>
                  <span className="padm-muted">{klDateTime(r.at)}</span> · <strong>{w.actions[r.action] ?? r.action}</strong>
                  {r.orgName && ` · ${r.orgName}`} · <span className="padm-muted">{r.operator}</span>
                </li>
              ))}
            </ul>
            {s.data && s.data.length === 50 && (
              <button className="button" onClick={() => setBefore(list[list.length - 1].at)}>
                {w.audit.more}
              </button>
            )}
          </>
        )
      }
    </Loaded>
  );
}
