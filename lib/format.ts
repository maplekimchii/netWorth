// ponytail: one user in Toronto, so "today" and date display use one fixed zone instead of a per-user setting.
export const TZ = "America/Toronto";

/** Today's date as YYYY-MM-DD in TZ. */
export function today(now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(now);
}

/** The day I say a message went out (YYYY-MM-DD), as a time on that day in TZ. For messages sent before they were recorded here. */
export function sentOn(day: string, now = new Date()): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) throw new Error("The sent date must look like 2026-12-01.");
  if (day > today(now)) throw new Error("The sent date is in the future.");
  return day === today(now) ? now : new Date(`${day}T17:00:00Z`); // midday in Toronto
}

export function addDays(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** "Oct 3" this year, "Oct 3, 2025" otherwise. Blank stays blank. */
export function niceDate(value: string | Date | null | undefined): string {
  if (!value) return "";
  const iso = typeof value === "string" ? value.slice(0, 10) : today(value);
  const d = new Date(`${iso}T00:00:00Z`);
  const sameYear = iso.slice(0, 4) === today().slice(0, 4);
  return d.toLocaleDateString("en-US", {
    timeZone: "UTC", month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** Only http(s) links reach an href; AI- or import-supplied javascript: URLs become "#". */
export function safeUrl(url: string | null | undefined): string {
  const u = (url ?? "").trim();
  if (/^https?:\/\//i.test(u)) return u;
  // A bare "linkedin.com/in/x" is a site, not a path in this app. Anything with a scheme (javascript:) stays blocked.
  return /^[\w-]+(\.[\w-]+)+(\/|$)/.test(u) ? `https://${u}` : "#";
}

export const label = (s: string) => s.replaceAll("_", " ");
export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Outlook on the web compose window, prefilled. Sends from whatever account is signed in there. */
export function composeUrl(to: string, subject: string, body: string): string {
  const q = new URLSearchParams({ to, subject, body });
  return `https://outlook.office.com/mail/deeplink/compose?${q.toString().replaceAll("+", "%20")}`;
}

// Outlook web styles typed text per line (<div class="elementToProof" style=...>) but inserts a link's
// body as a bare, unstyled node, so it shows in the editor's base font. Paste or insert the body in Outlook's own markup instead.
const OUTLOOK_STYLE = "font-family: Aptos, Aptos_EmbeddedFont, Aptos_MSFontService, Calibri, Helvetica, sans-serif; "
  + "font-size: 12pt; color: rgb(0, 0, 0);";

/** **bold** and *italic* (or _italic_) inside one line. An underscore inside a word (first_last@x.com) is left alone. */
function inline(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/\*\*(\S(?:.*?\S)?)\*\*/g, "<b>$1</b>")
    .replace(/(^|\W)([*_])(\S(?:.*?\S)?)\2(?=\W|$)/g, "$1<i>$3</i>");
}

/** A plain-text email body as Outlook's own HTML, one styled div per line. Lines starting "- " or "1. " become lists. */
export function outlookHtml(body: string) {
  const out: string[] = [];
  let list: { tag: "ul" | "ol"; items: string[] } | null = null;
  const flush = () => {
    if (list) out.push(`<${list.tag} style="${OUTLOOK_STYLE} margin: 0;">${list.items.map((i) => `<li>${i}</li>`).join("")}</${list.tag}>`);
    list = null;
  };
  for (const line of body.split(/\r?\n/)) {
    const m = /^\s*(?:([-*•])|\d+[.)])\s+(.*)$/.exec(line);
    const tag = m ? (m[1] ? "ul" : "ol") : null;
    if (list && list.tag !== tag) flush();
    if (m && tag) (list ??= { tag, items: [] }).items.push(inline(m[2]));
    else out.push(`<div class="elementToProof" style="${OUTLOOK_STYLE}">${inline(line) || "<br>"}</div>`);
  }
  flush();
  return out.join("");
}

/** LinkedIn message length cap: fits a connection request note (300 characters with Premium; free accounts get 200). */
export const LINKEDIN_LIMIT = 300;

/** A contact's line of work. Dropdown options; the AI picks from these too. */
export const TYPES = [
  "Investment Banking",
  "Sales & Trading",
  "Equity Research",
  "Private Equity",
  "Private Credit",
  "Hedge Funds",
  "Asset Management",
  "Pension Funds",
  "Venture Capital",
  "Quant & Prop Trading",
  "Wealth Management",
  "Corporate Development",
  "Transaction Advisory",
  "Commercial Banking",
  "Fintech",
  "Insurance",
  "Recruiting",
  "Other",
] as const;

/** A company's tier, grouped for the dropdown. The AI picks from these too. */
export const SCALES: Record<string, readonly string[]> = {
  Banks: ["Bulge Bracket", "Big 6 (Canada)", "Elite Boutique", "Middle Market Bank", "Regional Boutique"],
  "Buy side": ["Mega-fund", "Upper Middle Market Fund", "Middle Market Fund", "Lower Middle Market Fund",
    "Multi-Manager Hedge Fund", "Single-Manager Hedge Fund", "Asset Manager"],
  Pensions: ["Maple 8", "Other Pension / Sovereign Wealth"],
  Advisory: ["Big 4", "Advisory Boutique"],
  Other: ["Fintech / Startup", "Corporate", "Insurer", "Other"],
};
export const ALL_SCALES = Object.values(SCALES).flat();

/** Which pitch a contact gets. "" on a contact means guess it from their team and title. */
export const TRACKS = ["generic", "infra", "tech"] as const;
export type Track = (typeof TRACKS)[number];

// ponytail: keyword guess on team + title; set the contact's track by hand when it misses.
export function trackOf(c: { track?: string; team?: string; title?: string }): Track {
  if ((TRACKS as readonly string[]).includes(c.track ?? "")) return c.track as Track;
  const t = `${c.team ?? ""} ${c.title ?? ""}`;
  if (/infra|power|utilit|renewab|energy transition|\bpu ?& ?i\b/i.test(t)) return "infra";
  if (/\btmt\b|tech|software|saas|digital|internet|telecom/i.test(t)) return "tech";
  return "generic";
}

/** Which "why this field" pitch a contact gets when their sector has no pitch of its own. */
/** What auto-pick uses a template for (pickTemplate in lib/templating.ts). A template with no use is hand-picked only. */
export const TEMPLATE_USES = {
  cold: "Cold: no connection", waterloo: "Waterloo alum", shared: "Shared background",
  nudge: "First nudge", nudge_later: "Later nudge", keep_in_touch: "Keep in touch (they replied)",
} as const;
export type TemplateUse = keyof typeof TEMPLATE_USES;

export const ROLES = ["banking", "investing", "markets"] as const;
export type Role = (typeof ROLES)[number];
const ROLE_OF_TYPE: Record<string, Role> = {
  "Investment Banking": "banking", "Transaction Advisory": "banking", "Corporate Development": "banking", "Commercial Banking": "banking",
  "Private Equity": "investing", "Private Credit": "investing", "Hedge Funds": "investing", "Asset Management": "investing",
  "Pension Funds": "investing", "Venture Capital": "investing", "Wealth Management": "investing", "Insurance": "investing",
  "Sales & Trading": "markets", "Equity Research": "markets", "Quant & Prop Trading": "markets",
};
const ROLE_OF_SCALE_GROUP: Record<string, Role> = { Banks: "banking", Advisory: "banking", "Buy side": "investing", Pensions: "investing" };

/** The contact's type decides; without one, their company's scale does. Null when neither says. */
export function roleOf(c: { type?: string; scale?: string }): Role | null {
  if (c.type && ROLE_OF_TYPE[c.type]) return ROLE_OF_TYPE[c.type];
  const group = Object.entries(SCALES).find(([, v]) => v.includes(c.scale ?? ""))?.[0];
  return (group && ROLE_OF_SCALE_GROUP[group]) || null;
}

/** Email address formats, most common first. Tokens: {first}, {last}, {f} (first initial), {l} (last initial). */
const EMAIL_FORMATS = ["{first}.{last}", "{f}{last}", "{first}{last}", "{f}.{last}", "{first}_{last}", "{first}-{last}",
  "{last}.{first}", "{last}{f}", "{first}{l}", "{first}", "{last}"];

/** First and last name as plain lowercase letters: "José Kim-Lee, CFA" → jose, kimlee. Null without both. */
function nameParts(name: string) {
  const w = name.split(",")[0].normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .split(/\s+/).map((p) => p.replace(/[^a-z]/g, "")).filter(Boolean);
  return w.length < 2 ? null : { first: w[0], last: w.at(-1)! };
}

/** "{first}.{last}@rbc.com" + "Jane Doe" → "jane.doe@rbc.com". Empty when the format or name can't make one. */
export function applyEmailFormat(format: string, name: string): string {
  const p = nameParts(name);
  if (!p || !/^[^@\s]+@[^@\s]+\.[a-z]+$/i.test(format)) return "";
  return format.toLowerCase().replace(/\{(first|last|f|l)\}/g, (_, k: string) =>
    k === "f" ? p.first[0] : k === "l" ? p.last[0] : p[k as "first" | "last"]);
}

export const validEmailFormat = (f: string) => /\{(first|last)\}/.test(f) && applyEmailFormat(f, "Ab Cd") !== "";

/** The format most of these people's emails follow, with how many match it. Null when none match a known format. */
export function detectEmailFormat(people: { name: string; email: string }[]): { format: string; count: number } | null {
  const tally = new Map<string, number>();
  for (const { name, email } of people) {
    const e = email.trim().toLowerCase();
    const domain = e.split("@")[1];
    const f = domain && EMAIL_FORMATS.map((x) => `${x}@${domain}`).find((x) => applyEmailFormat(x, name) === e);
    if (f) tally.set(f, (tally.get(f) ?? 0) + 1);
  }
  const [best] = [...tally].sort((a, b) => b[1] - a[1]);
  return best ? { format: best[0], count: best[1] } : null;
}
