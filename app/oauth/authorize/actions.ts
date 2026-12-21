"use server";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { approve, checkAuthorize, deny, originOf } from "@/lib/oauth";
import { requireUser } from "@/lib/session";

/** The consent form posts the original request back; it's checked again before anything is issued. */
export async function decide(fd: FormData) {
  await requireUser();
  const params = Object.fromEntries([...fd.entries()].filter(([k, v]) => k.startsWith("p_") && typeof v === "string")
    .map(([k, v]) => [k.slice(2), v as string]));
  const origin = originOf(await headers());
  const r = await checkAuthorize(params, origin);
  if ("pageError" in r) throw new Error(r.pageError);
  if ("redirect" in r) redirect(r.redirect);
  redirect(fd.get("allow") === "1" ? await approve(r.ok, origin) : deny(r.ok, origin));
}
