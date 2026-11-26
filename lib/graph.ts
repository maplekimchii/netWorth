// Network graph: a tree built on request from contacts. Root is "me"; each level groups by one field; leaves are people.
import { label } from "./format";

export const BUILTIN_LEVELS = [
  "type", "scale", "company", "team", "title", "school", "program", "grad_year", "location", "status", "source", "how_connected",
] as const;
export const DEFAULT_LEVELS = ["type", "scale", "company"];
export const UNKNOWN = "Unknown";

export type GraphContact = {
  id: number; name: string; title: string; team: string; school: string; program: string; gradYear: number | null; location: string;
  status: string; source: string; howConnected: string; attributes: Record<string, string>; type: string;
  company: string | null; scale: string | null;
};

export type TreeNode = { name: string; count: number; contactId?: number; children?: TreeNode[] };

/** Levels are built-in field names or custom attribute keys written as "attr:<key>". */
export function levelLabel(level: string) {
  return label(level.replace(/^attr:/, ""));
}

/** A contact's values for one level. "How connected" holds several, comma- or semicolon-separated. */
function values(c: GraphContact, level: string): string[] {
  const v: Record<string, unknown> = {
    type: c.type, scale: c.scale, company: c.company, team: c.team, title: c.title, school: c.school, program: c.program,
    grad_year: c.gradYear, location: c.location, status: c.status && label(c.status), source: c.source && label(c.source), how_connected: c.howConnected,
  };
  const raw = level in v ? v[level] : c.attributes[level.replace(/^attr:/, "")];
  const s = raw == null ? "" : String(raw);
  // Title groups by its rank, the part before the first comma: "Managing Director, Canadian Head of Tech" → "Managing Director".
  const parts = (level === "how_connected" ? s.split(/[,;]/) : level === "title" ? [s.split(",")[0]] : [s]).map((p) => p.trim().replace(/\s+/g, " ")).filter(Boolean);
  return parts.length ? parts : [UNKNOWN];
}

/** Group contacts into nested levels. Bigger groups first; "Unknown" always last.
 * Values group case-insensitively ("Waterloo Alum" = "Waterloo alum"), shown as first seen.
 * A contact with several values sits under each of them. */
export function buildTree(contacts: GraphContact[], levels: string[], rootName = "Me"): TreeNode {
  const group = (rows: GraphContact[], depth: number): TreeNode[] => {
    if (depth === levels.length) {
      return rows.map((c) => ({ name: c.name, count: 1, contactId: c.id })).sort((a, b) => a.name.localeCompare(b.name));
    }
    const buckets = new Map<string, { name: string; rs: GraphContact[] }>();
    for (const c of rows) {
      // Map by lowercase key also drops a contact's own repeats ("Korean; korean").
      for (const [key, name] of new Map(values(c, levels[depth]).map((v) => [v.toLowerCase(), v]))) {
        if (!buckets.has(key)) buckets.set(key, { name, rs: [] });
        buckets.get(key)!.rs.push(c);
      }
    }
    return [...buckets.values()].map(({ name, rs }) => ({ name, count: rs.length, children: group(rs, depth + 1) }))
      .sort((a, b) => (a.name === UNKNOWN ? 1 : 0) - (b.name === UNKNOWN ? 1 : 0) || b.count - a.count || a.name.localeCompare(b.name));
  };
  return { name: rootName, count: contacts.length, children: group(contacts, 0) };
}

/** Parse ?levels=type,company into known levels only. */
export function parseLevels(raw: string | undefined, attributeKeys: string[]): string[] {
  const known = new Set<string>([...BUILTIN_LEVELS, ...attributeKeys.map((k) => `attr:${k}`)]);
  const levels = (raw ?? "").split(",").map((s) => s.trim()).filter((s) => known.has(s));
  return levels.length ? [...new Set(levels)] : DEFAULT_LEVELS;
}
