"use client";
// Which follow-up emails this member gets, in this workspace (follow-up
// extras design, E4). Each member sees and saves only their own switches;
// new-item emails and the weekly report go to owners and admins only, so
// staff do not see those two.
import { useEffect, useState } from "react";
import type { NotificationSettings as Switches } from "../../../packages/contracts/src/follow-up";
import { useCore, useResource, useAction, useWords, Notice, Loading } from "./state";

type Key = "newItems" | "assigned" | "overdue" | "morning" | "weekly";

export function NotificationSettings() {
  const w = useWords(),
    { client, workspace } = useCore(),
    a = useAction();
  const manager = workspace.role !== "staff";
  const current = useResource(() => client.execute("notificationSettings", {}), "notification-settings");
  const [draft, setDraft] = useState<Switches>();
  useEffect(() => {
    if (current.data) setDraft(current.data);
  }, [current.data]);
  const rows: { key: Key; label: string; hint: string; managerOnly?: boolean }[] = [
    {
      key: "newItems",
      label: w("New follow-ups from the agent", "Susulan baharu daripada ejen"),
      hint: w("One email each time the agent leaves a message, booking request or request for staff.", "Satu e-mel setiap kali ejen meninggalkan mesej, permintaan tempahan atau permintaan untuk kakitangan."),
      managerOnly: true,
    },
    {
      key: "assigned",
      label: w("A follow-up is assigned to me", "Susulan diberikan kepada saya"),
      hint: w("When someone else gives you an item.", "Apabila orang lain memberikan item kepada anda."),
    },
    {
      key: "overdue",
      label: w("Overdue reminders", "Peringatan lewat"),
      hint: w(
        "Once, when an item you handle passes its due time (between 8 am and 8 pm).",
        "Sekali, apabila item yang anda uruskan melepasi tarikh akhirnya (antara 8 pagi hingga 8 malam).",
      ),
    },
    {
      key: "morning",
      label: w("Morning summary", "Ringkasan pagi"),
      hint: w("One email at 8 am with how many items are open, yours and overdue.", "Satu e-mel pada 8 pagi dengan bilangan item terbuka, milik anda dan yang lewat."),
    },
    {
      key: "weekly",
      label: w("Weekly report", "Laporan mingguan"),
      hint: w("Monday at 8 am: calls answered, chats and requests last week.", "Isnin pada 8 pagi: panggilan dijawab, sembang dan permintaan minggu lalu."),
      managerOnly: true,
    },
  ];
  if (!draft) return <Loading error={current.error} />;
  return (
    <section className="core-panel" id="notifications">
      <h2>{w("Email notifications", "Pemberitahuan e-mel")}</h2>
      <p className="core-hint">
        {w(
          "For you only, in this workspace. Emails never include what a customer said, their name or number.",
          "Untuk anda sahaja, dalam ruang kerja ini. E-mel tidak pernah mengandungi apa yang pelanggan katakan, nama atau nombor mereka.",
        )}
      </p>
      <form
        className="core-form"
        onSubmit={async (e) => {
          e.preventDefault();
          const saved = await a.run(() =>
            client.execute("saveNotificationSettings", {
              newItems: draft.newItems,
              assigned: draft.assigned,
              overdue: draft.overdue,
              morning: draft.morning,
              weekly: draft.weekly,
              expectedRevision: draft.revision,
            }),
          );
          if (saved) setDraft(saved);
          else void current.reload();
        }}
      >
        <fieldset disabled={a.busy}>
          {rows
            .filter((r) => manager || !r.managerOnly)
            .map((r) => (
              <label key={r.key} className="notification-switch">
                <input
                  type="checkbox"
                  checked={draft[r.key]}
                  onChange={(e) => setDraft({ ...draft, [r.key]: e.target.checked })}
                />
                <span>
                  <strong>{r.label}</strong>
                  <small>{r.hint}</small>
                </span>
              </label>
            ))}
          <button className="button button-dark">{w("Save", "Simpan")}</button>
        </fieldset>
      </form>
      <Notice {...a} />
    </section>
  );
}
