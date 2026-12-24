"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { ALL_YEARS, WORK_YEAR_COOKIE, parseWorkYear } from "@/lib/work-year";

async function storeWorkYear(value: string) {
  const parsed = parseWorkYear(value);
  if (parsed === undefined) return false;
  const store = await cookies();
  store.set(WORK_YEAR_COOKIE, parsed === null ? ALL_YEARS : String(parsed), {
    path: "/",
    maxAge: 60 * 60 * 24 * 30,
    sameSite: "lax",
  });
  return true;
}

// Top-bar picker: switch the year without leaving the page.
export async function setWorkYear(value: string) {
  if (!(await storeWorkYear(value))) return;
  revalidatePath("/dashboard", "layout");
}

// Picker shown right after login: choose the year, then go on to the app.
export async function chooseWorkYear(formData: FormData) {
  await storeWorkYear(String(formData.get("year") ?? ""));
  const next = String(formData.get("next") ?? "");
  const safeNext = next.startsWith("/dashboard") && !next.includes("\\") && !next.startsWith("//") ? next : "/dashboard/sales";
  redirect(safeNext);
}
