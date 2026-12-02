"use client";
import { HOSTED } from "@/lib/hosted";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import {
  HttpCoreClient,
  CoreError,
  isResourceUnavailable,
} from "@/lib/core/client";
import type { Bootstrap, Session } from "../../../packages/contracts/src/core";
import { useExperience } from "../experience";
import { chooseCopy, errorKey, moreCopy, type ErrorContext } from "./error-copy";
export const CoreContext = createContext<{
  client: HttpCoreClient;
  workspace: Bootstrap;
  session: Session;
  epoch: number;
  refresh: () => void;
  switchWorkspace: (id: string) => void;
}>({} as never);
export const useCore = () => useContext(CoreContext);
export function useWords() {
  const { locale } = useExperience();
  return (en: string, ms: string) => (locale === "ms" ? ms : en);
}
export function errorText(error: unknown, ms = false, context?: ErrorContext) {
  // A proxy's page (not JSON) is worded by its status, as the connection
  // sentence whenever a later try may pass; an app error by its own code.
  const code = errorKey(error);
  const messages: Record<string, [string, string]> = {
    VERIFICATION_FAILED: [
      "We could not confirm you are human. Complete the check and try again.",
      "Kami tidak dapat mengesahkan anda manusia. Lengkapkan semakan dan cuba lagi.",
    ],
    SIGNUP_NOT_ALLOWED: [
      "Sign-up is by invitation only for now. Ask the JomCall team or your workspace owner for an invitation.",
      "Pendaftaran kini hanya melalui jemputan. Minta jemputan daripada pasukan JomCall atau pemilik ruang kerja anda.",
    ],
    WORKSPACE_NOT_ALLOWED: [
      "New workspaces are by invitation only for now. Ask the JomCall team for access, or open your invitation link.",
      "Ruang kerja baharu kini hanya melalui jemputan. Minta akses daripada pasukan JomCall, atau buka pautan jemputan anda.",
    ],
    PLAN_REQUIRED: [
      "Choose a plan with a phone number first, in Billing.",
      "Pilih pelan dengan nombor telefon dahulu, di Bil & penggunaan.",
    ],
    REQUEST_OPEN: [
      "You have already asked for a number. We are setting it up.",
      "Anda sudah meminta nombor. Kami sedang menyediakannya.",
    ],
    NUMBER_EXISTS: [
      "This workspace already has a phone number.",
      "Ruang kerja ini sudah mempunyai nombor telefon.",
    ],
    NUMBER_LIMIT: [
      "Every phone number your plan includes is already on. Switch one off first.",
      "Semua nombor telefon dalam pelan anda sudah dihidupkan. Matikan satu dahulu.",
    ],
    SLOT_UNAVAILABLE: [
      "Someone booked this time. Choose another slot.",
      "Waktu ini telah ditempah. Pilih waktu lain.",
    ],
    BOOKINGS_AFFECTED: [
      "Future appointments use this resource or schedule. Resolve them before making this change.",
      "Janji temu akan datang menggunakan sumber atau jadual ini. Selesaikannya sebelum membuat perubahan.",
    ],
    OUTSIDE_OPEN_HOURS: [
      "This time is outside saved branch hours. Choose another time.",
      "Waktu ini di luar waktu cawangan. Pilih waktu lain.",
    ],
    INVALID_BOOKING_TIME: [
      "Choose a 15-minute time slot, at least 15 minutes ahead and within 90 days.",
      "Pilih waktu sela 15 minit, sekurang-kurangnya 15 minit dari sekarang dan dalam 90 hari.",
    ],
    MODEL_UNAVAILABLE: [
      HOSTED
        ? "The model is unavailable right now. Try again shortly. Your question is preserved."
        : "Local model unavailable. Start it and retry. Your question is preserved.",
      HOSTED
        ? "Model tidak tersedia sekarang. Cuba lagi sebentar. Soalan anda dikekalkan."
        : "Model setempat tiada. Mulakan dan cuba lagi. Soalan anda dikekalkan.",
    ],
    HOSTED_MODEL_REQUIRED: [
      HOSTED
        ? "The AI model isn't set up correctly. Ask JomCall support to check it. Your question is preserved."
        : "The hosted model is not set up: its key is missing or refused, or its name is wrong. Check and retry. Your question is preserved.",
      HOSTED
        ? "Model AI belum disediakan dengan betul. Minta sokongan JomCall menyemaknya. Soalan anda dikekalkan."
        : "Model hos belum disediakan: kuncinya tiada atau ditolak, atau namanya salah. Semak dan cuba lagi. Soalan anda dikekalkan.",
    ],
    MODEL_DISABLED: [
      HOSTED
        ? "Text answers are turned off. Knowledge and bookings still work."
        : "Local text inference is disabled. Knowledge and bookings still work.",
      HOSTED
        ? "Jawapan teks dimatikan. Pengetahuan dan tempahan masih berfungsi."
        : "Inferens teks setempat dimatikan. Pengetahuan dan tempahan masih berfungsi.",
    ],
    MODEL_CHANGED: [
      "The model changed. Start a new test session.",
      "Model telah berubah. Mulakan sesi ujian baharu.",
    ],
    INPUT_BUDGET_EXCEEDED: [
      HOSTED
        ? "This test is too long for the model. Shorten the question or agent instructions."
        : "This test exceeds the local model input budget. Shorten the question or agent instructions.",
      HOSTED
        ? "Ujian ini terlalu panjang untuk model. Pendekkan soalan atau arahan ejen."
        : "Ujian melebihi had input model setempat. Pendekkan soalan atau arahan ejen.",
    ],
    TEST_EXPIRED: [
      "This test expired. Start a new session.",
      "Ujian tamat tempoh. Mulakan sesi baharu.",
    ],
    TURN_ACTIVE: [
      "A turn is already running. Wait or stop it first.",
      "Satu giliran sedang berjalan. Tunggu atau hentikannya dahulu.",
    ],
    TEST_SESSION_OWNER: [
      "Resume from the original signed-in session or start a new test.",
      "Sambung daripada sesi log masuk asal atau mulakan ujian baharu.",
    ],
    UNAUTHORIZED: [
      "Session ended. Sign in again.",
      "Sesi tamat. Log masuk semula.",
    ],
    FORBIDDEN: [
      "Your role cannot make this change.",
      "Peranan anda tidak dibenarkan membuat perubahan ini.",
    ],
    NOT_FOUND: [
      "Record unavailable or access removed.",
      "Rekod tiada atau akses ditarik balik.",
    ],
    CONFLICT: [
      "This record changed. Reload and review before saving again. Your input is preserved.",
      "Rekod telah berubah. Muat semula dan semak sebelum menyimpan. Input anda dikekalkan.",
    ],
    VALIDATION_ERROR: [
      "Check required fields and valid formats.",
      "Semak medan wajib dan format yang sah.",
    ],
    CAPABILITY_UNAVAILABLE: [
      "This is not available yet.",
      "Ini belum tersedia.",
    ],
    AUTH_UNAVAILABLE: [
      HOSTED
        ? "Sign-in is unavailable right now. Try again shortly."
        : "Local sign-in service unavailable. Start local services and retry.",
      HOSTED
        ? "Log masuk tidak tersedia sekarang. Cuba lagi sebentar."
        : "Perkhidmatan log masuk setempat tiada. Mulakan perkhidmatan dan cuba lagi.",
    ],
    DATABASE_UNAVAILABLE: [
      HOSTED
        ? "The service is unavailable right now. Try again shortly."
        : "Local database unavailable. Start local services and retry.",
      HOSTED
        ? "Perkhidmatan tidak tersedia sekarang. Cuba lagi sebentar."
        : "Pangkalan data setempat tiada. Mulakan perkhidmatan dan cuba lagi.",
    ],
    OFFLINE: [
      "Connection interrupted. Your input is preserved.",
      "Sambungan terputus. Input anda dikekalkan.",
    ],
    DISCLOSURE_REQUIRED: [
      "Add a greeting and an AI introduction before publishing.",
      "Tambah salam dan pengenalan AI sebelum menerbitkan.",
    ],
    CHANGES_MOVED: [
      "Something changed since you opened this. Check the list again.",
      "Ada perubahan sejak anda membuka ini. Semak senarai sekali lagi.",
    ],
    DELETION_PENDING: [
      "Deletion is pending. Editing is locked.",
      "Pemadaman sedang diproses. Suntingan dikunci.",
    ],
    EXPORT_EXPIRED: [
      "Export expired. Request a new export.",
      "Eksport tamat tempoh. Mohon eksport baharu.",
    ],
    PAYMENTS_NOT_CONNECTED: [
      "Payments are not connected yet. No money was taken.",
      "Pembayaran belum disambungkan. Tiada wang diambil.",
    ],
    PAYMENT_PROVIDER_UNAVAILABLE: [
      "The payment provider did not answer. No money was taken; try again.",
      "Penyedia pembayaran tidak menjawab. Tiada wang diambil; cuba lagi.",
    ],
    PAYMENT_PROVIDER_ERROR: [
      "The payment provider refused the request. No money was taken.",
      "Penyedia pembayaran menolak permintaan. Tiada wang diambil.",
    ],
    PAYMENT_PROVIDER_BUSY: [
      "The payment provider is busy. Wait a minute and try again.",
      "Penyedia pembayaran sibuk. Tunggu seminit dan cuba lagi.",
    ],
    PAYMENT_CREDENTIALS_REJECTED: [
      "The payment provider rejected JomCall's keys. Ask the operator to check them.",
      "Penyedia pembayaran menolak kunci JomCall. Minta pengendali menyemaknya.",
    ],
    TRIAL_USED: [
      "Trial credit has already been claimed.",
      "Kredit percubaan telah dituntut.",
    ],
    INVALID_TOPUP: [
      "Choose an amount between RM 10 and RM 5,000.",
      "Pilih jumlah antara RM 10 dan RM 5,000.",
    ],
    TOO_MANY_PENDING: [
      "Several top-ups are still waiting for payment. Finish or wait for them first.",
      "Beberapa tambah nilai masih menunggu bayaran. Selesaikan atau tunggu dahulu.",
    ],
    CONVERSATION_CLOSED: [
      "This chat is resolved. Replies are closed; a new customer message starts a new chat.",
      "Perbualan ini selesai. Balasan ditutup; mesej baharu pelanggan memulakan perbualan baharu.",
    ],
    LOCATION_IN_USE: [
      "Primary or assigned branch cannot be archived.",
      "Cawangan utama atau yang digunakan tidak boleh diarkibkan.",
    ],
  };
  return chooseCopy(error, code, { ...moreCopy, ...messages }, context)[ms ? 1 : 0];
}
export function useResource<T>(load: () => Promise<T>, key: string) {
  const { epoch } = useCore();
  const [record, setRecord] = useState<{ key: string; data: T }>();
  const [error, setError] = useState<unknown>();
  const latest = useRef(load);
  latest.current = load;
  useEffect(() => {
    let alive = true;
    const fetchData = () =>
      latest
        .current()
        .then((v) => {
          if (alive) {
            setRecord({ key, data: v });
            setError(undefined);
          }
        })
        .catch((e) => {
          if (alive) {
            setError(e);
            if (isResourceUnavailable(e)) setRecord(undefined);
          }
        });
    void fetchData();
    const focus = () => {
      if (document.visibilityState === "visible") void fetchData();
    };
    const timer = setInterval(focus, 15000);
    window.addEventListener("focus", focus);
    return () => {
      alive = false;
      clearInterval(timer);
      window.removeEventListener("focus", focus);
    };
  }, [key, epoch]);
  const reload = async () => {
    try {
      const data = await latest.current();
      setRecord({ key, data });
      setError(undefined);
      return true;
    } catch (e) {
      setError(e);
      if (isResourceUnavailable(e)) setRecord(undefined);
      return false;
    }
  };
  return { data: record?.key === key ? record.data : undefined, error, reload };
}
export function useAction() {
  const { refresh } = useCore();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<unknown>(),
    [saved, setSaved] = useState(false);
  const lock = useRef(false);
  async function run<T>(action: () => Promise<T>): Promise<T | undefined> {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(undefined);
    setSaved(false);
    try {
      const value = await action();
      refresh();
      setSaved(true);
      return value;
    } catch (e) {
      setError(e);
      return undefined;
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return { run, busy, error, saved };
}
export function Notice({
  error,
  saved,
  context,
}: {
  error?: unknown;
  saved?: boolean;
  // The screen the error happened on, when it changes the wording.
  context?: ErrorContext;
}) {
  const { locale, href } = useExperience();
  const w = useWords();
  return error ? (
    <div className="storage-warning" role="alert">
      {errorText(error, locale === "ms", context)}
      {/* The invitation page has its own sign-in link, which keeps the invitation. */}
      {error instanceof CoreError &&
        error.status === 401 &&
        context !== "invite" && (
          <a href={href("/login")}>{w(" Sign in", " Log masuk")}</a>
        )}
    </div>
  ) : saved ? (
    <p className="core-success" role="status">
      {w(
        HOSTED ? "Saved." : "Saved to local workspace.",
        HOSTED ? "Disimpan." : "Disimpan dalam ruang kerja setempat.",
      )}
    </p>
  ) : null;
}
export function Loading({ error }: { error?: unknown }) {
  const w = useWords();
  return error ? (
    <Notice error={error} />
  ) : (
    <p role="status">{w("Loading workspace…", "Memuatkan ruang kerja…")}</p>
  );
}
// Stands in for the plan card while its code or its data loads, so the
// billing page never shows an empty box.
export function PlanLoading() {
  const w = useWords();
  return (
    <div className="core-panel core-plan-placeholder">
      <p role="status">{w("Loading plans…", "Memuatkan pelan…")}</p>
    </div>
  );
}
export function Heading({
  eyebrow,
  title,
  description,
  children,
}: {
  eyebrow?: string;
  title: string;
  description: string;
  children?: React.ReactNode;
}) {
  return (
    <div className="product-page-heading">
      <div>
        {eyebrow && <p className="eyebrow">{eyebrow}</p>}
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {children}
    </div>
  );
}
