// The call log's one line for a call's result, shared with the contact
// timeline so the two cannot drift.
import type { CallSummary } from "../../../packages/contracts/src/phone";

export function outcomeText(
  c: Pick<CallSummary, "state" | "refusal" | "outcome">,
  w: (en: string, ms: string) => string,
) {
  if (c.state === "refused")
    return c.refusal === "LINES_BUSY" || c.refusal === "CALLER_LIMIT"
      ? w("Busy line played", "Talian sibuk dimainkan")
      : c.refusal === "NO_PHONE_ENTITLEMENT"
        ? w(
            "Not answered: no plan with a phone number. Choose a plan in Billing.",
            "Tidak dijawab: tiada pelan dengan nombor telefon. Pilih pelan di Bil & penggunaan.",
          )
        : c.refusal === "WALLET_UNFUNDED" || c.refusal === "WALLET_EXHAUSTED"
          ? w(
              "Not answered: the wallet was empty. Top up in Billing.",
              "Tidak dijawab: dompet kosong. Tambah nilai di Bil & penggunaan.",
            )
          : c.refusal === "CALLS_SUSPENDED"
            ? w(
                "Not answered: JomCall paused calls for this workspace. Contact JomCall support.",
                "Tidak dijawab: JomCall menghentikan sementara panggilan untuk ruang kerja ini. Hubungi sokongan JomCall.",
              )
            : w("Not answered", "Tidak dijawab");
  if (c.state === "active") return w("On the line", "Sedang dalam talian");
  const map: Record<string, [string, string]> = {
    answered: ["Answered", "Dijawab"],
    booked: ["Booked by the agent", "Ditempah oleh ejen"],
    booking_proposed: ["Booking to confirm", "Tempahan untuk disahkan"],
    message: ["Message taken", "Mesej diambil"],
    handoff: ["Staff follow-up", "Susulan staf"],
    transferred: ["Transferred", "Dipindahkan"],
    transfer_failed: ["Transfer not answered", "Pindahan tidak dijawab"],
    abandoned: ["Caller hung up", "Pemanggil meletak telefon"],
  };
  const pair = c.outcome ? map[c.outcome] : undefined;
  return pair ? w(pair[0], pair[1]) : w("Ended", "Tamat");
}

// The call list's filter: one contact's calls wins over the caller picker,
// and "all" sends nothing, so the default list is the old request.
export type CallerFilter = "all" | "known" | "unknown";
export function callFilter(
  contact: string | undefined,
  caller: CallerFilter,
): { contact?: string; caller?: "known" | "unknown" } {
  if (contact) return { contact };
  return caller === "all" ? {} : { caller };
}
