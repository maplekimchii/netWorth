"use client";
// The Assistant: a drawer on every page that works the whole app from plain text (same tools as the MCP server).
// Not the per-draft "Edit with AI" chat in drafts.tsx, which only rewrites the draft beside it.
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AgentEvent, AgentRequest, Decision } from "@/lib/agent";
import { label } from "@/lib/format";
import { readEvents } from "./client";

type Args = Record<string, unknown>;
type Part =
  | { kind: "thinking" | "text" | "error"; text: string }
  | { kind: "tool"; id: string; name: string; args: Args; status: "running" | "done" | "error"; result?: unknown }
  | { kind: "confirm"; id: string; name: string; args: Args; answer?: "approved" | "denied" };
type Turn = { role: "me"; text: string } | { role: "ai"; parts: Part[] };
type Saved = { turns: Turn[]; responseId: string | null };

/** Fold one stream event into a reply's parts, in arrival order. */
export function addEvent(parts: Part[], e: AgentEvent): Part[] {
  const last = parts.at(-1);
  if (e.type === "thinking" || e.type === "text" || e.type === "error") {
    return last?.kind === e.type && e.type !== "error" ? [...parts.slice(0, -1), { ...last, text: last.text + e.text }] : [...parts, { kind: e.type, text: e.text }];
  }
  if (e.type === "tool") {
    const part = { kind: "tool" as const, id: e.id, name: e.name, args: e.args, status: e.status, result: e.result };
    return parts.some((p) => p.kind === "tool" && p.id === e.id) ? parts.map((p) => (p.kind === "tool" && p.id === e.id ? part : p)) : [...parts, part];
  }
  return e.type === "confirm" ? [...parts, { kind: "confirm", id: e.id, name: e.name, args: e.args }] : parts;
}

const KEY = "assistant";
// ponytail: the chat lives in this tab (sessionStorage); store it in the database if it's ever missed across devices.
function load(): Saved {
  try { return JSON.parse(sessionStorage.getItem(KEY) ?? "") as Saved; } catch { return { turns: [], responseId: null }; }
}

function suggestions(path: string): string[] {
  if (path === "/") return ["What's due today?", "Draft follow-ups for everyone who's due", "How is my reply rate?"];
  if (/^\/contacts\/\d+/.test(path)) return ["Draft a message to this person", "What do I know about them?", "They replied: mark it and set up a call"];
  if (/^\/companies\/\d+/.test(path)) return ["Find people here", "Refresh the news", "Who haven't I messaged here?"];
  if (path.startsWith("/drafts")) return ["Which drafts have been sitting longest?", "Make this draft shorter"];
  return ["Who haven't I messaged yet?", "Find infrastructure people at CPP Investments", "What's due today?"];
}

/** The first short text argument says what the action is about: "Search contacts · RBC". */
function about(args: Args): string {
  const v = Object.values(args).find((x) => (typeof x === "string" && x.trim()) || Array.isArray(x));
  return Array.isArray(v) ? `${v.length} selected` : typeof v === "string" ? (v.length > 60 ? `${v.slice(0, 60)}…` : v) : "";
}
const title = (name: string) => label(name).replace(/^./, (c) => c.toUpperCase());

const DRAFT_TOOLS = new Set(["draft_message", "save_draft", "revise_draft", "update_draft", "convert_draft_to_linkedin", "switch_draft_to_email"]);
/** The draft a tool call produced, for the card. Result shapes differ per tool (lib/mcp.ts). */
function draftOf(p: Extract<Part, { kind: "tool" }>) {
  if (!DRAFT_TOOLS.has(p.name) || p.status !== "done" || !p.result || typeof p.result !== "object") return null;
  const r = p.result as { message?: Args } & Args, m = r.message ?? r;
  const body = m.body ?? p.args.body;
  if (typeof body !== "string" || !body) return null;
  const contactId = m.contactId ?? p.args.contact_id;
  return { subject: String(m.subject ?? p.args.subject ?? ""), body, href: Number.isInteger(contactId) ? `/contacts/${contactId as number}#draft` : "/drafts" };
}

/** Reply text with [label](/path) links; everything else is plain text. */
function Text({ text }: { text: string }) {
  return text.split(/(\[[^\]\n]+\]\((?:\/|https:\/\/)[^)\s]*\))/).map((s, i) => {
    const m = /^\[([^\]]+)\]\((.*)\)$/.exec(s);
    if (!m) return s;
    return m[2].startsWith("/") ? <Link key={i} href={m[2]}>{m[1]}</Link> : <a key={i} href={m[2]} target="_blank" rel="noopener">{m[1]}</a>;
  });
}

/** Sidebar button plus the drawer. `children` is the button's icon and label, from the server layout. */
export function Assistant({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [responseId, setResponseId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState<AbortController | null>(null);
  const log = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  // The drawer renders nothing until opened, so restoring the saved chat on first open cannot mismatch the server HTML.
  const toggle = (on: boolean) => {
    if (on && !loaded) { const s = load(); setTurns(s.turns ?? []); setResponseId(s.responseId ?? null); setLoaded(true); }
    setOpen(on);
  };
  const toggleRef = useRef(toggle);
  useEffect(() => { toggleRef.current = toggle; });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") { e.preventDefault(); toggleRef.current(!document.querySelector(".assistant")); }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  useEffect(() => { if (open) box.current?.focus(); }, [open]);
  useEffect(() => { log.current?.scrollTo(0, log.current.scrollHeight); }, [turns]);
  useEffect(() => {
    if (loaded && !busy) sessionStorage.setItem(KEY, JSON.stringify({ turns, responseId } satisfies Saved));
  }, [loaded, busy, turns, responseId]);

  const lastAi = turns.at(-1)?.role === "ai" ? (turns.at(-1) as Extract<Turn, { role: "ai" }>) : null;
  const waiting = lastAi?.parts.find((p) => p.kind === "confirm" && !p.answer) as Extract<Part, { kind: "confirm" }> | undefined;

  const run = async (req: AgentRequest, me?: string) => {
    const ctl = new AbortController();
    setBusy(ctl);
    setTurns((t) => [...t, ...(me ? [{ role: "me" as const, text: me }] : []), { role: "ai", parts: [] }]);
    const add = (e: AgentEvent) => setTurns((ts) => {
      const t = ts[ts.length - 1];
      return t.role === "ai" ? [...ts.slice(0, -1), { ...t, parts: addEvent(t.parts, e) }] : ts;
    });
    let refresh = false;
    try {
      const res = await fetch("/api/agent", {
        method: "POST", signal: ctl.signal, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...req, previousResponseId: responseId, page: path + window.location.search } satisfies AgentRequest),
      });
      for await (const e of readEvents<AgentEvent>(res)) {
        if (e.type === "done") { if (e.responseId) setResponseId(e.responseId); refresh ||= e.wrote; } else add(e);
        if (e.type === "tool") refresh = true; // stopped mid-turn: still show what changed
      }
    } catch (err) {
      add({ type: "error", text: ctl.signal.aborted ? "Stopped." : (err as Error).message });
    }
    setBusy(null);
    if (refresh) router.refresh();
  };

  /** Answer the pending delete. A new message while one is pending counts as "no". */
  const answer = (approved: boolean, then?: string) => {
    if (!waiting || busy) return;
    const decision: Decision = { id: waiting.id, name: waiting.name, args: waiting.args, approved };
    setTurns((ts) => ts.map((t) => (t.role !== "ai" ? t : {
      ...t, parts: t.parts.map((p) => (p.kind === "confirm" && p.id === waiting.id ? { ...p, answer: approved ? "approved" as const : "denied" as const } : p)),
    })));
    void run({ decision, input: then }, then);
  };
  const ask = (text = input) => {
    const request = text.trim();
    if (!request || busy) return;
    setInput("");
    if (waiting) answer(false, request); else void run({ input: request }, request);
  };
  const reset = () => { setTurns([]); setResponseId(null); box.current?.focus(); };

  return (
    <>
      <button type="button" className="nav-link assistant-open" aria-expanded={open} onClick={() => toggle(!open)}>{children}<kbd>⌘K</kbd></button>
      {open && createPortal(
        <aside className="assistant" aria-label="Assistant" onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); toggle(false); } }}>
          <div className="card-head">
            <h2>Assistant</h2>
            <span className="muted small">Works across the whole app</span>
            <span className="spacer" />
            {turns.length > 0 && <button type="button" className="btn btn-sm btn-ghost" disabled={!!busy} onClick={reset}>New chat</button>}
            <button type="button" className="btn btn-sm btn-ghost" aria-label="Close assistant" onClick={() => toggle(false)}>✕</button>
          </div>
          <div className="chat-log" ref={log} aria-live="polite">
            {!turns.length && (
              <div className="assistant-empty">
                <p className="muted small">Ask in plain words. I can find and save people, draft and revise messages, track replies and applications, and run batches. I never send anything: you send from the draft.</p>
                {suggestions(path).map((s) => <button key={s} type="button" className="chip" onClick={() => ask(s)}>{s}</button>)}
              </div>
            )}
            {turns.map((t, i) => t.role === "me" ? <div key={i} className="chat-msg me">{t.text}</div> : (
              <div key={i} className="chat-ai">
                {t.parts.map((p, j) => {
                  const live = !!busy && i === turns.length - 1 && j === t.parts.length - 1;
                  if (p.kind === "thinking") return <details key={j} className="chat-step"><summary>{live ? "Thinking…" : "Thought"}</summary><div className="chat-thinking">{p.text}</div></details>;
                  if (p.kind === "text") return <div key={j} className="chat-msg ai"><Text text={p.text} /></div>;
                  if (p.kind === "error") return <div key={j} className="chat-msg ai error" role="alert">{p.text}</div>;
                  if (p.kind === "confirm") return (
                    <div key={j} className="card assistant-card">
                      <strong>{title(p.name)}?</strong>
                      <p className="small">This is permanent. <code>{JSON.stringify(p.args)}</code></p>
                      {p.answer ? <p className="muted small">{p.answer === "approved" ? "Approved" : "Declined"}</p> : (
                        <div className="row">
                          <button type="button" className="btn btn-sm btn-primary" disabled={!!busy} onClick={() => answer(true)}>Delete</button>
                          <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => answer(false)}>Keep</button>
                        </div>
                      )}
                    </div>
                  );
                  if (p.kind !== "tool") return null;
                  const d = draftOf(p);
                  return (
                    <div key={j}>
                      <details className="chat-step">
                        <summary><span className={`tool-${p.status}`} aria-hidden>{p.status === "running" ? "◌" : p.status === "done" ? "✓" : "✕"}</span> {title(p.name)}
                          {about(p.args) && <span> · {about(p.args)}</span>}{p.status === "running" ? "…" : p.status === "error" ? " (failed)" : ""}</summary>
                        <pre className="chat-thinking">{JSON.stringify({ arguments: p.args, result: p.result }, null, 1)}</pre>
                      </details>
                      {d && (
                        <div className="card assistant-card">
                          {d.subject && <strong>{d.subject}</strong>}
                          <p className="assistant-draft">{d.body}</p>
                          <Link className="btn btn-sm" href={d.href}>Review and send</Link>
                        </div>
                      )}
                    </div>
                  );
                })}
                {busy && i === turns.length - 1 && !t.parts.length && <div className="chat-step">Working…</div>}
              </div>
            ))}
          </div>
          <div className="chat-input">
            <textarea ref={box} aria-label="Message to the assistant" rows={2} value={input}
              placeholder={waiting ? "Answer above, or type to keep it and move on" : "Ask for anything in the app"}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); ask(); } }} />
            {busy ? <button type="button" className="btn btn-sm" onClick={() => busy.abort()}>Stop</button>
              : <button type="button" className="btn btn-sm btn-primary" disabled={!input.trim()} onClick={() => ask()}>Send</button>}
          </div>
        </aside>, document.body)}
    </>
  );
}
