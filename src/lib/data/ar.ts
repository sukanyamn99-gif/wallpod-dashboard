import { differenceInDays } from "date-fns";
import { getFullProjectReport } from "@/lib/data/project-sales";
import type { FullProjectRow } from "@/lib/data/project-sales";
import { yearOf } from "@/lib/work-year";

const AGING_BUCKETS = [
  { label: "0-30 วัน", min: 0, max: 30 },
  { label: "31-60 วัน", min: 31, max: 60 },
  { label: "61-90 วัน", min: 61, max: 90 },
  { label: "90+ วัน", min: 91, max: Infinity },
];

export interface ReceivableRow extends FullProjectRow {
  ageDays: number;
}

export interface ArDashboardData {
  kpis: {
    totalOutstanding: number;
    receivableCount: number;
    avgAgeDays: number;
    oldestAgeDays: number;
  };
  agingBuckets: { label: string; count: number; amount: number }[];
  byStatus: { status: string; amount: number; count: number }[];
  byCustomer: { customerName: string; amount: number; count: number }[];
  list: ReceivableRow[];
  // What jobs from EARLIER years still owe, set aside from everything above when
  // a single year is chosen so the figures for that year stay its own. null when
  // every year is shown (nothing is set aside) or nothing is left from before.
  carryOver: { count: number; amount: number } | null;
}

// Aging counts from when the ใบวางบิล was actually issued (per the user's
// explicit request), not the job's own project_date — a job billed months
// after it closed shouldn't look overdue from day one. A job can have up
// to 3 installments, each possibly billed via its own ใบวางบิล on a
// different date; the earliest one is used so a still-outstanding job
// shows its true worst-case age (matching "ลูกหนี้ค้างนานที่สุด"'s intent).
// Falls back to project_date for a job that was never billed at all —
// nothing else to anchor the clock to.
function billingStartDate(r: FullProjectRow): string {
  const billingDates = [r.billingNoteDate1, r.billingNoteDate2, r.billingNoteDate3].filter(
    (d): d is string => !!d,
  );
  if (billingDates.length === 0) return r.projectDate;
  return billingDates.reduce((earliest, d) => (d < earliest ? d : earliest));
}

export async function getArDashboardData(year: number | null = null): Promise<ArDashboardData> {
  const { rows: allRows } = await getFullProjectReport();
  const now = new Date();

  // A chosen year shows that year's jobs only; whatever earlier years' jobs
  // still owe is reported separately (carryOver) rather than disappearing.
  const isOwing = (r: FullProjectRow) => !r.isCancelled && (r.outstanding ?? 0) >= 1;
  const rows = year === null ? allRows : allRows.filter((r) => yearOf(r.projectDate) === year);
  const earlierOwing = year === null ? [] : allRows.filter((r) => (yearOf(r.projectDate) ?? year) < year && isOwing(r));
  const carryOver =
    earlierOwing.length > 0
      ? { count: earlierOwing.length, amount: earlierOwing.reduce((sum, r) => sum + (r.outstanding ?? 0), 0) }
      : null;

  // Threshold at ฿1 rather than 0: some imported jobs have a few satang of
  // "outstanding_amount" left over from splitting an odd total across two
  // installments (e.g. ฿691,123.70 ÷ 2 → ฿0.03 unaccounted for), even though
  // both installments are marked paid — that's rounding noise, not a real debt.
  const receivables: ReceivableRow[] = rows
    .filter((r) => !r.isCancelled && (r.outstanding ?? 0) >= 1)
    .map((r) => ({ ...r, ageDays: differenceInDays(now, new Date(billingStartDate(r))) }))
    .sort((a, b) => b.ageDays - a.ageDays);

  const totalOutstanding = receivables.reduce((sum, r) => sum + (r.outstanding ?? 0), 0);
  const receivableCount = receivables.length;
  const avgAgeDays =
    receivableCount > 0 ? receivables.reduce((sum, r) => sum + r.ageDays, 0) / receivableCount : 0;
  const oldestAgeDays = receivableCount > 0 ? Math.max(...receivables.map((r) => r.ageDays)) : 0;

  const agingBuckets = AGING_BUCKETS.map(({ label, min, max }) => {
    const inBucket = receivables.filter((r) => r.ageDays >= min && r.ageDays <= max);
    return {
      label,
      count: inBucket.length,
      amount: inBucket.reduce((sum, r) => sum + (r.outstanding ?? 0), 0),
    };
  });

  const statuses = Array.from(new Set(receivables.map((r) => r.status).filter((s): s is string => !!s)));
  const byStatus = statuses.map((status) => {
    const inStatus = receivables.filter((r) => r.status === status);
    return {
      status,
      amount: inStatus.reduce((sum, r) => sum + (r.outstanding ?? 0), 0),
      count: inStatus.length,
    };
  });

  const customerNames = Array.from(new Set(receivables.map((r) => r.customerName)));
  const byCustomer = customerNames
    .map((customerName) => {
      const inCustomer = receivables.filter((r) => r.customerName === customerName);
      return {
        customerName,
        amount: inCustomer.reduce((sum, r) => sum + (r.outstanding ?? 0), 0),
        count: inCustomer.length,
      };
    })
    .sort((a, b) => b.amount - a.amount)
    .slice(0, 8);

  return {
    kpis: { totalOutstanding, receivableCount, avgAgeDays, oldestAgeDays },
    agingBuckets,
    byStatus,
    byCustomer,
    list: receivables,
    carryOver,
  };
}
