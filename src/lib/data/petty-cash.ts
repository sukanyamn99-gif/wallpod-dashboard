import { createClient, isSupabaseConfigured } from "@/lib/supabase/server";
import type { PettyCashTransaction, PettyCashTransactionType, WhtFormType, WhtIncomeType } from "@/lib/types";
import { isCostBucket } from "@/lib/job-cost-buckets";

const COLUMNS =
  "id, doc_no, transaction_date, transaction_type, amount, description, balance_after, recorded_by, created_at, category, biller_name, job_no, vat_amount, wht_amount, pre_vat_amount, cost_bucket, is_cancelled, wht_cert_no, wht_rate, wht_form_type, payee_tax_id, payee_address, income_type, profiles(full_name), petty_cash_job_allocations(job_no, amount, sort_order)";

type Row = {
  id: string;
  doc_no: string;
  transaction_date: string;
  transaction_type: string;
  amount: number | string;
  description: string;
  balance_after: number | string;
  recorded_by: string | null;
  created_at: string;
  category: string | null;
  biller_name: string | null;
  job_no: string | null;
  vat_amount: number | string;
  wht_amount: number | string;
  pre_vat_amount: number | string | null;
  cost_bucket: string | null;
  is_cancelled: boolean;
  wht_cert_no: string | null;
  wht_rate: number | string | null;
  wht_form_type: string | null;
  payee_tax_id: string | null;
  payee_address: string | null;
  income_type: string;
  profiles: { full_name: string } | null;
  petty_cash_job_allocations: { job_no: string; amount: number | string; sort_order: number }[] | null;
};

function mapRow(row: Row): PettyCashTransaction {
  return {
    id: row.id,
    docNo: row.doc_no,
    transactionDate: row.transaction_date,
    transactionType: row.transaction_type as PettyCashTransactionType,
    amount: Number(row.amount),
    description: row.description,
    balanceAfter: Number(row.balance_after),
    recordedById: row.recorded_by,
    recordedByName: row.profiles?.full_name ?? "",
    createdAt: row.created_at,
    category: row.category,
    billerName: row.biller_name,
    jobNo: row.job_no,
    jobAllocations: [...(row.petty_cash_job_allocations ?? [])]
      .sort((a, b) => a.sort_order - b.sort_order)
      .map((a) => ({ jobNo: a.job_no, amount: Number(a.amount) })),
    costBucket: isCostBucket(row.cost_bucket) ? row.cost_bucket : null,
    isCancelled: !!row.is_cancelled,
    vatAmount: Number(row.vat_amount),
    whtAmount: Number(row.wht_amount),
    preVatAmount: row.pre_vat_amount === null ? null : Number(row.pre_vat_amount),
    whtCertNo: row.wht_cert_no,
    whtRate: row.wht_rate === null ? null : Number(row.wht_rate),
    whtFormType: row.wht_form_type as WhtFormType | null,
    payeeTaxId: row.payee_tax_id,
    payeeAddress: row.payee_address,
    incomeType: row.income_type as WhtIncomeType,
  };
}

// Ordered newest-first for display; the current balance is simply the
// first row here (or 0 if the ledger is empty) since balance_after already
// reflects the running total as of that transaction.
//
// Cancelled (ยกเลิก) rows are left out unless asked for: every report, the
// WHT certificate list and the expenses dashboard must not count them — only
// the petty-cash ledger page itself shows them (struck through).
export async function getPettyCashTransactions(
  { includeCancelled = false }: { includeCancelled?: boolean } = {},
): Promise<PettyCashTransaction[]> {
  if (!isSupabaseConfigured()) return [];

  const supabase = await createClient();
  let query = supabase.from("petty_cash_transactions").select(COLUMNS).order("created_at", { ascending: false });
  if (!includeCancelled) query = query.eq("is_cancelled", false);
  const { data, error } = await query;
  if (error) throw error;

  // @ts-expect-error -- Supabase types the joined relation loosely here
  return (data ?? []).map(mapRow);
}

export async function getPettyCashTransactionById(id: string): Promise<PettyCashTransaction | null> {
  if (!isSupabaseConfigured()) return null;

  const supabase = await createClient();
  const { data, error } = await supabase.from("petty_cash_transactions").select(COLUMNS).eq("id", id).maybeSingle();
  if (error) throw error;
  if (!data) return null;

  // @ts-expect-error -- Supabase types the joined relation loosely here
  return mapRow(data);
}

// Distinct รายการ text actually typed before, most-recent-first, split by
// เติมเงิน/ใช้จ่าย since the two mean very different things — feeds the
// quick-select chips on the entry form alongside the fixed suggestions.
export async function getRecentPettyCashDescriptions(
  limit = 8,
): Promise<Record<PettyCashTransactionType, string[]>> {
  const byType: Record<PettyCashTransactionType, string[]> = { topup: [], expense: [] };
  if (!isSupabaseConfigured()) return byType;

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("petty_cash_transactions")
    .select("transaction_type, description")
    .order("created_at", { ascending: false })
    .limit(300);
  if (error) throw error;

  const seen: Record<PettyCashTransactionType, Set<string>> = { topup: new Set(), expense: new Set() };
  for (const row of data ?? []) {
    const type = row.transaction_type as PettyCashTransactionType;
    const desc = row.description?.trim();
    if (!desc || !byType[type] || seen[type].has(desc) || byType[type].length >= limit) continue;
    seen[type].add(desc);
    byType[type].push(desc);
  }
  return byType;
}

// Distinct ผู้เบิก names actually used before, most-recent-first — same
// quick-select idea as getRecentPettyCashDescriptions, but ผู้เบิก only
// applies to ใช้จ่าย rows (เติมเงิน has no biller), so no per-type split needed.
export async function getRecentPettyCashBillers(limit = 8): Promise<string[]> {
  if (!isSupabaseConfigured()) return [];

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("petty_cash_transactions")
    .select("biller_name")
    .eq("transaction_type", "expense")
    .not("biller_name", "is", null)
    .order("created_at", { ascending: false })
    .limit(300);
  if (error) throw error;

  const seen = new Set<string>();
  const billers: string[] = [];
  for (const row of data ?? []) {
    const name = row.biller_name?.trim();
    if (!name || seen.has(name) || billers.length >= limit) continue;
    seen.add(name);
    billers.push(name);
  }
  return billers;
}
