"use client";
import { useActionState, useState } from "react";
import { draftWithAI, saveDraft, type Draft, type DraftState } from "@/app/actions";
import { Submit } from "@/components/client";
import { LINKEDIN_LIMIT } from "@/lib/format";

type Template = { id: number; name: string; kind: "initial" | "followup" };

export function DraftEditor({ contactId, templates, preferredId, channel }: {
  contactId: number; templates: Template[]; preferredId?: number; channel: Draft["channel"];
}) {
  const preferredKind = templates.find((t) => t.id === preferredId)?.kind ?? "initial";
  const [state, run] = useActionState<DraftState, FormData>(draftWithAI.bind(null, contactId), null);
  const [blank, setBlank] = useState<Draft | null>(null);
  const d = blank ?? state?.draft;
  return (
    <div className="card-body">
      <form action={(fd) => { setBlank(null); run(fd); }} className="stack" style={{ gap: 8 }}>
        <textarea name="instruction" rows={2} aria-label="Instructions for the AI"
          placeholder={'Optional instructions on top of the template, e.g. "focus on their payments work, mention we both did FYDP"'} />
        <div className="row">
        <select name="templateId" defaultValue={preferredId} aria-label="Template" style={{ flex: 1, width: "auto" }}>
          {templates.map((t, i) => <option key={t.id} value={t.id}>{i + 1}. {t.name}</option>)}
        </select>
        <Submit className="btn btn-primary" pending="Drafting…">Draft with AI</Submit>
        <button type="button" className="btn btn-ghost"
          onClick={() => setBlank({ subject: "", body: "", kind: preferredKind, channel, unfilled: [] })}>Write it myself</button>
        </div>
      </form>
      {state?.error && <p className="note" role="alert">{state.error}</p>}
      {d && (
        // key resets the fields when a new draft arrives
        <form key={blank ? "blank" : d.subject + d.body} action={saveDraft.bind(null, contactId)} className="stack" style={{ gap: 12 }}>
          {d.unfilled.length > 0 && <p className="note">Not filled in yet: {d.unfilled.join(", ")}</p>}
          <input type="hidden" name="kind" value={d.kind} />
          <input type="hidden" name="channel" value={d.channel} />
          {d.channel === "linkedin" ? <p className="muted small">LinkedIn message: no email on file. Keep it under {LINKEDIN_LIMIT} characters.</p>
            : <label className="field"><span>Subject</span><input name="subject" defaultValue={d.subject} /></label>}
          <label className="field"><span>{d.channel === "linkedin" ? "Message" : <>Body <span className="hint">**bold**, *italic*, lines starting &quot;- &quot; or &quot;1. &quot; become lists</span></>}</span>
            <textarea name="body" rows={d.channel === "linkedin" ? 6 : 14} defaultValue={d.body} /></label>
          <div className="row" style={{ justifyContent: "flex-end" }}><Submit className="btn btn-primary">Save draft</Submit></div>
        </form>
      )}
    </div>
  );
}
