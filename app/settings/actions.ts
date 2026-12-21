"use server";
import { revalidatePath } from "next/cache";
import * as oauth from "@/lib/oauth";
import { requireUser } from "@/lib/session";

const id = (fd: FormData) => {
  const n = Number(fd.get("id"));
  if (!Number.isInteger(n)) throw new Error("Bad id");
  return n;
};

export async function createApiKey(_prev: unknown, fd: FormData) {
  await requireUser();
  const name = String(fd.get("name") ?? "").trim() || "API key";
  const key = await oauth.createKey(name);
  revalidatePath("/settings");
  return { key, name };
}

export async function deleteApiKey(fd: FormData) {
  await requireUser();
  await oauth.deleteKey(id(fd));
  revalidatePath("/settings");
}

export async function disconnectApp(fd: FormData) {
  await requireUser();
  await oauth.disconnect(id(fd));
  revalidatePath("/settings");
}
