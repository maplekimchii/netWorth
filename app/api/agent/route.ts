// Assistant panel. Streams newline-delimited JSON events (thinking, tool calls, text) as the agent works.
// Behind proxy.ts and auth(): this is the signed-in user's own session, not the MCP token.
import { revalidatePath } from "next/cache";
import OpenAI from "openai";
import { auth } from "@/auth";
import { runAgent, type AgentEvent, type AgentRequest } from "@/lib/agent";
import { AIError } from "@/lib/templating";

export const maxDuration = 300; // a turn can chain web searches and drafts

export async function POST(req: Request) {
  if (!(await auth())) return new Response("Sign in first.", { status: 401 });
  const a = await req.json() as AgentRequest;
  const enc = new TextEncoder();
  let gone = false; // the user pressed Stop or closed the tab
  return new Response(new ReadableStream({
    async start(ctl) {
      const send = (e: AgentEvent) => { if (!gone) ctl.enqueue(enc.encode(JSON.stringify(e) + "\n")); };
      let ran = false;
      try {
        for await (const e of runAgent(a)) {
          if (gone) break; // no further tools run
          if (e.type === "tool") ran = true;
          send(e);
        }
      } catch (e) {
        if (!(e instanceof AIError || e instanceof OpenAI.APIError)) console.error(e);
        send({ type: "error", text: e instanceof AIError || e instanceof OpenAI.APIError ? e.message : "Something went wrong." });
      }
      if (ran) revalidatePath("/", "layout"); // the open app shows the change
      if (!gone) ctl.close();
    },
    cancel() { gone = true; },
  }), { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" } });
}
