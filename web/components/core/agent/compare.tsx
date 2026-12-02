"use client";
import { useState } from "react";
import type {
  AgentSettings,
  Version,
} from "../../../../packages/contracts/src/core";
import { useCore, useWords, useResource, Loading } from "../state";
import {
  changeLine,
  groupChanges,
  groupTotal,
  KIND_HEADING,
  SETTING_FIELDS,
  settingText,
} from "./rules";

// Two versions side by side, or a version and the draft. The change list
// uses the publish sheet's wording; changed settings also show their text
// before and after, which the publish sheet leaves out.
export function Compare({
  agentId,
  versions,
  from: initialFrom,
  onClose,
}: {
  agentId: string;
  versions: Version[];
  from: string;
  onClose: () => void;
}) {
  const { client } = useCore(),
    w = useWords();
  const words = (x: { en: string; ms: string }) => w(x.en, x.ms);
  const [from, setFrom] = useState(initialFrom),
    [to, setTo] = useState<string>("draft");
  const r = useResource(
    () => client.execute("compareVersions", { id: agentId, from, to }),
    `${agentId}|${from}|${to}`,
  );
  const packs = useResource(() => client.execute("packs", {}), "packs");
  const packName = (id: string) => {
    const p = packs.data?.find((x) => x.id === id);
    return p ? w(p.name.en, p.name.ms) : undefined;
  };
  const label = (v: Version) => `${w("Version", "Versi")} ${v.sequence}`;
  const settingKeys = r.data
    ? (Object.keys(SETTING_FIELDS) as (keyof AgentSettings)[]).filter(
        (k) =>
          JSON.stringify(r.data!.settings.from[k] ?? null) !==
          JSON.stringify(r.data!.settings.to[k] ?? null),
      )
    : [];
  const groups = r.data
    ? groupChanges(r.data.changes.filter((c) => c.kind !== "setting"))
    : [];
  return (
    <section className="core-compare agent-compare" aria-labelledby="agent-compare-h">
      <h3 id="agent-compare-h">{w("Compare versions", "Bandingkan versi")}</h3>
      <div className="agent-compare-pick">
        <label>
          <span>{w("From", "Dari")}</span>
          <select
            value={from}
            onChange={(e) => {
              setFrom(e.target.value);
              if (e.target.value === to) setTo("draft");
            }}
          >
            {versions.map((v) => (
              <option key={v.id} value={v.id}>
                {label(v)}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>{w("To", "Kepada")}</span>
          <select value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="draft">{w("Your draft", "Draf anda")}</option>
            {versions
              .filter((v) => v.id !== from)
              .map((v) => (
                <option key={v.id} value={v.id}>
                  {label(v)}
                </option>
              ))}
          </select>
        </label>
      </div>
      <div role="status" aria-live="polite" aria-busy={!r.data && !r.error}>
        {r.error || !r.data ? (
          <Loading error={r.error} />
        ) : r.data.count === 0 ? (
          <p>{w("No differences.", "Tiada perbezaan.")}</p>
        ) : (
          <p>
            {w(
              r.data.count === 1 ? "1 difference" : `${r.data.count} differences`,
              `${r.data.count} perbezaan`,
            )}
          </p>
        )}
      </div>
      {r.data && settingKeys.length > 0 && (
        <section className="agent-group" aria-labelledby="agent-compare-settings">
          <h4 id="agent-compare-settings">{words(KIND_HEADING.setting)}</h4>
          {settingKeys.map((k) => (
            <div key={k} className="agent-compare-setting">
              <strong>{words(SETTING_FIELDS[k])}</strong>
              <dl>
                <dt>{w("Before", "Sebelum")}</dt>
                <dd>{settingText(r.data!.settings.from[k], w) || "-"}</dd>
                <dt>{w("After", "Selepas")}</dt>
                <dd>{settingText(r.data!.settings.to[k], w) || "-"}</dd>
              </dl>
            </div>
          ))}
        </section>
      )}
      {groups.map((g) => (
        <section
          key={g.kind}
          className="agent-group"
          aria-labelledby={"agent-compare-" + g.kind}
        >
          <h4 id={"agent-compare-" + g.kind}>{words(KIND_HEADING[g.kind])}</h4>
          {g.collapsed ? (
            <p className="agent-group-sum">
              {w(`${groupTotal(g.lines)} changes`, `${groupTotal(g.lines)} perubahan`)}
            </p>
          ) : null}
          <ul className="agent-changes">
            {g.lines.map((c, i) => (
              <li key={i} data-op={c.op}>
                {words(changeLine(c, packName))}
              </li>
            ))}
          </ul>
        </section>
      ))}
      <button type="button" onClick={onClose}>
        {w("Close", "Tutup")}
      </button>
    </section>
  );
}
