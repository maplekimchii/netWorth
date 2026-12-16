"use client";
import { useState } from "react";
import { startJob } from "@/app/actions";
import { Submit } from "@/components/client";
import { label, plural } from "@/lib/format";

type Person = { id: number; name: string; company: string | null; status: string; title: string; hasEmail: boolean; hasType: boolean };
type Kind = "draft" | "email" | "enrich";

const TASKS: { kind: Kind; title: string; desc: string }[] = [
  { kind: "draft", title: "Draft messages", desc: "An email for each, or a LinkedIn message when there's no email. You review every draft." },
  { kind: "email", title: "Fill in emails", desc: "Guesses missing emails from each company's email format." },
  { kind: "enrich", title: "Fill in fields", desc: "Fills blank type, scale, team, and school." },
];

/** Batch AI: pick a task, pick people, start. "Missing" picks the people the task would actually change. */
export function BatchForm({ people, templates }: { people: Person[]; templates: { id: number; name: string; kind: string }[] }) {
  const [kind, setKind] = useState<Kind>("draft");
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const needs = (p: Person) => (kind === "email" ? !p.hasEmail : kind === "enrich" ? !p.hasType : true);
  const toggle = (id: number) => setPicked((s) => { const n = new Set(s); if (!n.delete(id)) n.add(id); return n; });
  const n = picked.size;
  const start = kind === "draft" ? `Draft ${plural(n, "message")}` : kind === "email" ? `Fill in ${plural(n, "email")}` : `Fill in fields for ${plural(n, "contact")}`;

  return (
    <form action={startJob} className="stack">
      <section className="card">
        <div className="card-head"><h2>1. What to do</h2></div>
        <div className="card-body stack" style={{ gap: 12 }}>
          <div className="tasks" role="radiogroup" aria-label="Task">
            {TASKS.map((t) => (
              <label key={t.kind} className="task">
                <input type="radio" name="kind" value={t.kind} checked={kind === t.kind} onChange={() => setKind(t.kind)} />
                <span className="title">{t.title}</span>
                <span className="sub">{t.desc}</span>
              </label>
            ))}
          </div>
          {kind === "draft" && (
            <div className="form-grid">
              <label className="field"><span>Template</span>
                <select name="templateId" defaultValue="">
                  <option value="">Auto: pick for each person</option>
                  {templates.map((t, i) => <option key={t.id} value={t.id}>{i + 1}. {t.name}</option>)}
                </select></label>
              <label className="field"><span>Instruction <span className="hint">optional</span></span>
                <input name="instruction" placeholder="e.g. mention a shared school if there is one" /></label>
            </div>
          )}
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>2. Who <span className="meta">{n} of {people.length} picked</span></h2>
          <span className="row">
            {kind !== "draft" && (
              <button type="button" className="btn btn-sm" onClick={() => setPicked(new Set(people.filter(needs).map((p) => p.id)))}>
                Pick everyone missing {kind === "email" ? "an email" : "a type"} ({people.filter(needs).length})
              </button>
            )}
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setPicked(new Set(people.map((p) => p.id)))}>All</button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => setPicked(new Set())}>None</button>
          </span>
        </div>
        {people.length ? (
          <ul className="list">
            {people.map((p) => (
              <li key={p.id}>
                <input type="checkbox" name="contactId" value={p.id} id={`c-${p.id}`} checked={picked.has(p.id)} onChange={() => toggle(p.id)} />
                <label className="grow" htmlFor={`c-${p.id}`}>
                  <span className="title">{p.name}</span>{p.company && <span className="muted"> · {p.company}</span>}
                  <div className="sub">{label(p.status)}{p.title && ` · ${p.title}`}</div>
                </label>
                {kind === "draft" && !p.hasEmail && <span className="pill">LinkedIn</span>}
                {kind === "email" && !p.hasEmail && <span className="pill s-warn">No email</span>}
                {kind === "enrich" && !p.hasType && <span className="pill s-warn">No type</span>}
              </li>
            ))}
          </ul>
        ) : <p className="empty">No contacts match these filters.</p>}
        <div className="card-body row batch-foot">
          <Submit className="btn btn-primary" pending="Starting…" disabled={!n}>{n ? start : "Pick people to start"}</Submit>
        </div>
      </section>
    </form>
  );
}
