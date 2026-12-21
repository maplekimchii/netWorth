// Outlook add-in API (public/addin): the open email's addresses → that contact's unsent draft, and marking it sent.
// Bearer token: an API key from Settings (or the legacy MCP_TOKEN); proxy.ts skips this path.
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db } from "@/db";
import { contacts, messages } from "@/db/schema";
import { getContact, markSent, markUnsent } from "@/lib/data";
import { outlookHtml } from "@/lib/format";
import { verifyBearer } from "@/lib/oauth";

const unauthorized = () => Response.json({ error: "Wrong or missing API key." }, { status: 401 });

/** ?email=a@x.com&email=b@y.com (the email's To and From): the first one that's a saved contact, with their newest unsent draft.
 * A follow-up wins over a first email: the add-in replies in an existing thread. */
export async function GET(req: Request) {
  if (!(await verifyBearer(req))) return unauthorized();
  const emails = new URL(req.url).searchParams.getAll("email").map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (!emails.length) return Response.json({ error: "No email addresses given." }, { status: 400 });
  const [hit] = await db.select({ id: contacts.id }).from(contacts).where(inArray(sql`lower(${contacts.email})`, emails)).limit(1);
  const c = hit && (await getContact(hit.id));
  if (!c) return Response.json({ contact: null, emails });
  const [d] = await db.select().from(messages).where(and(eq(messages.contactId, c.id), isNull(messages.sentAt)))
    .orderBy(desc(sql`${messages.kind} = 'followup'`), desc(messages.createdAt)).limit(1);
  return Response.json({
    contact: { id: c.id, name: c.name, company: c.company, status: c.status },
    draft: d ? { id: d.id, subject: d.subject, body: d.body, html: outlookHtml(d.body), channel: d.channel } : null,
  });
}

/** { messageId, undo? }: record the draft as sent by email (the reply was opened), or undo that. */
export async function POST(req: Request) {
  if (!(await verifyBearer(req))) return unauthorized();
  const { messageId, undo } = (await req.json().catch(() => ({}))) as { messageId?: unknown; undo?: unknown };
  if (!Number.isInteger(messageId)) return Response.json({ error: "messageId must be an integer." }, { status: 400 });
  await (undo ? markUnsent(messageId as number) : markSent(messageId as number, new Date(), "email"));
  revalidatePath("/", "layout");
  return Response.json({ ok: true });
}
