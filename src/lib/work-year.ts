import { cookies } from "next/headers";
import { createClient, isSupabaseConfigured } from "@/lib/supabase/server";

// The year the person chose to work in (picked right after login, changeable
// from the top bar). It lives in a cookie so every page can read it on the
// server. null means "every year". With no choice made yet it is the current
// year, so a page opened directly still shows this year rather than everything.
export const WORK_YEAR_COOKIE = "work-year";
export const ALL_YEARS = "all";

export function currentCalendarYear(): number {
  // Thai time, so the year turns over at midnight in Bangkok.
  return Number(new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Bangkok" }).slice(0, 4));
}

export function parseWorkYear(value: string | null | undefined): number | null | undefined {
  if (value === ALL_YEARS) return null;
  if (!value || !/^\d{4}$/.test(value)) return undefined;
  const year = Number(value);
  return year > 1900 && year < 2200 ? year : undefined;
}

export async function getWorkYear(): Promise<number | null> {
  const store = await cookies();
  const parsed = parseWorkYear(store.get(WORK_YEAR_COOKIE)?.value);
  return parsed === undefined ? currentCalendarYear() : parsed;
}

// [from, to) bounds for a date column — "2026-01-01" up to, not including,
// "2027-01-01". Works for date columns and for timestamps alike. null when
// every year is wanted.
export function yearRange(year: number | null): { from: string; to: string } | null {
  if (year === null) return null;
  return { from: `${year}-01-01`, to: `${year + 1}-01-01` };
}

// The year a date (or timestamp) falls in, read in Thai time. null if empty.
export function yearOf(date: string | null | undefined): number | null {
  if (!date) return null;
  const day = date.length <= 10 ? date : new Date(date).toLocaleDateString("sv-SE", { timeZone: "Asia/Bangkok" });
  const year = Number(day.slice(0, 4));
  return Number.isFinite(year) && year > 1900 ? year : null;
}

// Every year from the first one with data up to this year, newest first, plus
// the chosen year so it never drops out of the list.
export async function getAvailableWorkYears(selected: number | null): Promise<number[]> {
  const thisYear = currentCalendarYear();
  let first = thisYear;
  if (isSupabaseConfigured()) {
    try {
      const supabase = await createClient();
      const [{ data: projects }, { data: quotations }] = await Promise.all([
        supabase.from("projects").select("project_date").order("project_date", { ascending: true }).limit(1),
        supabase.from("quotations").select("quote_date").order("quote_date", { ascending: true }).limit(1),
      ]);
      for (const date of [projects?.[0]?.project_date, quotations?.[0]?.quote_date]) {
        const y = yearOf(date as string | null | undefined);
        if (y !== null && y < first) first = y;
      }
    } catch {
      // The picker still works with just the current year.
    }
  }
  const years = new Set<number>();
  for (let y = first; y <= thisYear; y++) years.add(y);
  if (selected !== null) years.add(selected);
  return Array.from(years).sort((a, b) => b - a);
}

// Whether a dated record belongs to the chosen year (always true for "every year").
export function inYear(date: string | null | undefined, year: number | null): boolean {
  return year === null || yearOf(date) === year;
}
