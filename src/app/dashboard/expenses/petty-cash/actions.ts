"use server";

import { revalidatePath } from "next/cache";
import { createClient, isSupabaseConfigured } from "@/lib/supabase/server";
import { generateWhtCertNo } from "@/lib/wht-cert-no";
import type { PettyCashTransactionType, WhtFormType, WhtIncomeType } from "@/lib/types";
import { isCostBucket } from "@/lib/job-cost-buckets";

const WHT_FORM_TYPES: WhtFormType[] = ["ภ.ง.ด.1", "ภ.ง.ด.2", "ภ.ง.ด.3", "ภ.ง.ด.53"];
const WHT_INCOME_TYPES: WhtIncomeType[] = ["1", "2", "3", "4a", "4b", "5", "6"];

function num(v: FormDataEntryValue | null): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function str(v: FormDataEntryValue | null): string | null {
  const s = String(v ?? "").trim();
  return s === "" ? null : s;
}

async function generateDocNo(supabase: Awaited<ReturnType<typeof createClient>>): Promise<string> {
  const now = new Date();
  const yy = String(now.getFullYear() + 543 - 2500).padStart(2, "0"); // BE short year, matches JOB NO./doc-no convention
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const prefix = `PC${yy}${mm}`;

  // Based on the highest existing sequence number, not a plain row count —
  // a deleted transaction leaves a gap, and count+1 would then collide
  // with a still-surviving higher-numbered row (hit in production for
  // billing documents' doc-no generator, which used the same pattern).
  const { data, error } = await supabase.from("petty_cash_transactions").select("doc_no").like("doc_no", `${prefix}%`);
  if (error) throw error;

  let max = 0;
  for (const row of data ?? []) {
    const n = parseInt(row.doc_no.slice(prefix.length), 10);
    if (Number.isFinite(n)) max = Math.max(max, n);
  }
  const seq = String(max + 1).padStart(3, "0");
  return `${prefix}${seq}`;
}

// Written outside the RPC on purpose: the RPCs only own balance_after, and
// leaving their signatures alone means running the column migration can't
// break the already-deployed app in the gap before this code ships. Returns
// an error string, or null on success. A missing value clears the column.
async function savePreVatAmount(
  supabase: Awaited<ReturnType<typeof createClient>>,
  match: { column: "id" | "doc_no"; value: string },
  formData: FormData,
): Promise<string | null> {
  const raw = str(formData.get("pre_vat_amount"));
  const preVat = raw === null ? null : num(raw);
  const { data, error } = await supabase
    .from("petty_cash_transactions")
    .update({ pre_vat_amount: preVat })
    .eq(match.column, match.value)
    .select("id");
  if (error) return error.message;
  if (!data || data.length === 0) return "ไม่มีสิทธิ์บันทึกราคาก่อนภาษีมูลค่าเพิ่ม";
  return null;
}

// Same out-of-RPC pattern as savePreVatAmount above. Only an expense tied to a
// JOB feeds job cost, but the choice is stored whenever one is made.
async function saveCostBucket(
  supabase: Awaited<ReturnType<typeof createClient>>,
  match: { column: "id" | "doc_no"; value: string },
  formData: FormData,
): Promise<string | null> {
  const raw = formData.get("cost_bucket");
  const costBucket = isCostBucket(raw) ? raw : null;
  const { data, error } = await supabase
    .from("petty_cash_transactions")
    .update({ cost_bucket: costBucket })
    .eq(match.column, match.value)
    .select("id");
  if (error) return error.message;
  if (!data || data.length === 0) return "ไม่มีสิทธิ์บันทึกประเภทต้นทุน";
  return null;
}

// Cost attribution of an expense: one or more (JOB, amount) rows. A single row
// with no amount means "the whole entry" (the common case); with several rows
// every amount is required and together they must equal the entry's amount, so
// job cost totals stay exact. Same rules as a payment voucher's split.
function parseJobAllocations(
  formData: FormData,
  amount: number,
): { error: string } | { allocations: { jobNo: string; amount: number }[] } {
  const jobNos = formData.getAll("alloc_job_no").map((v) => String(v).trim());
  const amounts = formData.getAll("alloc_amount").map((v) => num(v));
  const raw = jobNos.map((jobNo, i) => ({ jobNo, amount: amounts[i] ?? 0 })).filter((row) => row.jobNo || row.amount > 0);
  if (raw.some((row) => !row.jobNo)) return { error: "กรุณาเลือกเลขที่ Job ให้ครบทุกแถวที่แบ่งต้นทุน" };
  if (raw.length === 1 && raw[0].amount <= 0) raw[0].amount = amount;
  if (raw.some((row) => row.amount <= 0)) return { error: "กรุณากรอกยอดที่แบ่งให้แต่ละ Job" };

  // The same JOB listed twice is just one allocation.
  const merged = new Map<string, number>();
  for (const row of raw) merged.set(row.jobNo, Math.round(((merged.get(row.jobNo) ?? 0) + row.amount) * 100) / 100);
  const allocations = [...merged].map(([jobNo, allocAmount]) => ({ jobNo, amount: allocAmount }));
  const total = allocations.reduce((sum, a) => sum + a.amount, 0);
  if (allocations.length > 0 && Math.abs(total - amount) > 0.005) {
    return {
      error: `ยอดที่แบ่งให้แต่ละ Job รวม ${total.toLocaleString("th-TH", { minimumFractionDigits: 2 })} บาท ต้องเท่ากับจำนวนเงิน ${amount.toLocaleString("th-TH", { minimumFractionDigits: 2 })} บาท`,
    };
  }
  return { allocations };
}

// Written outside the RPC (like the columns above) so its signature stays as it
// was. Replaces the entry's allocation rows; an entry that is not an expense, or
// has no JOB, ends up with none.
async function replaceJobAllocations(
  supabase: Awaited<ReturnType<typeof createClient>>,
  match: { column: "id" | "doc_no"; value: string },
  allocations: { jobNo: string; amount: number }[],
): Promise<string | null> {
  const { data: found, error: findErr } = await supabase
    .from("petty_cash_transactions")
    .select("id")
    .eq(match.column, match.value)
    .maybeSingle();
  if (findErr) return findErr.message;
  if (!found) return "ไม่พบรายการ";

  const { error: deleteErr } = await supabase.from("petty_cash_job_allocations").delete().eq("transaction_id", found.id);
  if (deleteErr) return deleteErr.message;
  if (allocations.length > 0) {
    const { error: insertErr } = await supabase.from("petty_cash_job_allocations").insert(
      allocations.map((a, i) => ({ transaction_id: found.id, job_no: a.jobNo, amount: a.amount, sort_order: i })),
    );
    if (insertErr) return insertErr.message;
  }
  return null;
}

export async function createPettyCashTransaction(formData: FormData) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถบันทึกได้ในโหมดทดลอง" };
  }

  const transactionType = String(formData.get("transaction_type") ?? "");
  if (transactionType !== "topup" && transactionType !== "expense") {
    return { error: "กรุณาเลือกประเภทรายการ" };
  }
  const amount = num(formData.get("amount"));
  if (amount <= 0) return { error: "กรุณากรอกจำนวนเงินให้ถูกต้อง" };
  const description = String(formData.get("description") ?? "").trim();
  if (!description) return { error: "กรุณากรอกรายละเอียด" };
  const whtFormType = str(formData.get("wht_form_type"));
  if (whtFormType && !WHT_FORM_TYPES.includes(whtFormType as WhtFormType)) {
    return { error: "ประเภทแบบภาษีหัก ณ ที่จ่ายไม่ถูกต้อง" };
  }
  const incomeType = str(formData.get("income_type")) ?? "5";
  if (!WHT_INCOME_TYPES.includes(incomeType as WhtIncomeType)) {
    return { error: "ประเภทเงินได้ไม่ถูกต้อง" };
  }

  const parsedAllocations = transactionType === "expense" ? parseJobAllocations(formData, amount) : { allocations: [] };
  if ("error" in parsedAllocations) return { error: parsedAllocations.error };
  const allocations = parsedAllocations.allocations;

  const supabase = await createClient();
  const docNo = await generateDocNo(supabase);
  const whtAmount = num(formData.get("wht_amount"));
  const existingWhtCertNo = str(formData.get("wht_cert_no"));
  const whtCertNo = whtAmount > 0 && !existingWhtCertNo ? await generateWhtCertNo(supabase) : existingWhtCertNo;

  const { error } = await supabase.rpc("record_petty_cash_transaction", {
    p_doc_no: docNo,
    p_type: transactionType satisfies PettyCashTransactionType,
    p_amount: amount,
    p_description: description,
    p_category: str(formData.get("category")),
    p_biller_name: str(formData.get("biller_name")),
    // The first JOB stays on the entry itself for display and search.
    p_job_no: allocations[0]?.jobNo ?? null,
    p_vat_amount: num(formData.get("vat_amount")),
    p_wht_amount: whtAmount,
    p_transaction_date: str(formData.get("transaction_date")) ?? new Date().toISOString().slice(0, 10),
    p_wht_rate: formData.get("wht_rate") ? num(formData.get("wht_rate")) : null,
    p_wht_form_type: whtFormType,
    p_wht_cert_no: whtCertNo,
    p_payee_tax_id: str(formData.get("payee_tax_id")),
    p_payee_address: str(formData.get("payee_address")),
    p_income_type: incomeType,
  });
  if (error) return { error: error.message };

  if (allocations.length > 0) {
    const allocError = await replaceJobAllocations(supabase, { column: "doc_no", value: docNo }, allocations);
    if (allocError) return { error: `บันทึกรายการสำเร็จ แต่บันทึกการแบ่ง Job ไม่สำเร็จ: ${allocError}` };
  }

  if (str(formData.get("pre_vat_amount")) !== null) {
    const preVatError = await savePreVatAmount(supabase, { column: "doc_no", value: docNo }, formData);
    if (preVatError) return { error: `บันทึกรายการสำเร็จ แต่บันทึกราคาก่อนภาษีไม่สำเร็จ: ${preVatError}` };
  }

  if (isCostBucket(formData.get("cost_bucket"))) {
    const bucketError = await saveCostBucket(supabase, { column: "doc_no", value: docNo }, formData);
    if (bucketError) return { error: `บันทึกรายการสำเร็จ แต่บันทึกประเภทต้นทุนไม่สำเร็จ: ${bucketError}` };
  }

  revalidatePath("/dashboard/expenses/petty-cash");
  revalidatePath("/dashboard/expenses");
  return { error: null, docNo };
}

export async function updatePettyCashTransaction(id: string, formData: FormData) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถบันทึกได้ในโหมดทดลอง" };
  }

  const transactionType = String(formData.get("transaction_type") ?? "");
  if (transactionType !== "topup" && transactionType !== "expense") {
    return { error: "กรุณาเลือกประเภทรายการ" };
  }
  const amount = num(formData.get("amount"));
  if (amount <= 0) return { error: "กรุณากรอกจำนวนเงินให้ถูกต้อง" };
  const description = String(formData.get("description") ?? "").trim();
  if (!description) return { error: "กรุณากรอกรายละเอียด" };
  const whtFormType = str(formData.get("wht_form_type"));
  if (whtFormType && !WHT_FORM_TYPES.includes(whtFormType as WhtFormType)) {
    return { error: "ประเภทแบบภาษีหัก ณ ที่จ่ายไม่ถูกต้อง" };
  }
  const incomeType = str(formData.get("income_type")) ?? "5";
  if (!WHT_INCOME_TYPES.includes(incomeType as WhtIncomeType)) {
    return { error: "ประเภทเงินได้ไม่ถูกต้อง" };
  }

  const parsedAllocations = transactionType === "expense" ? parseJobAllocations(formData, amount) : { allocations: [] };
  if ("error" in parsedAllocations) return { error: parsedAllocations.error };
  const allocations = parsedAllocations.allocations;

  const supabase = await createClient();

  // The document number can be corrected here. A blank field keeps the current
  // number; a number another entry already uses is refused before anything is saved.
  const newDocNo = str(formData.get("doc_no"));
  let docNoToSave: string | null = null;
  if (newDocNo) {
    const { data: current, error: currentErr } = await supabase
      .from("petty_cash_transactions")
      .select("doc_no")
      .eq("id", id)
      .maybeSingle();
    if (currentErr) return { error: currentErr.message };
    if (!current) return { error: "ไม่พบรายการนี้" };
    if (current.doc_no !== newDocNo) {
      const { data: taken, error: takenErr } = await supabase
        .from("petty_cash_transactions")
        .select("id")
        .eq("doc_no", newDocNo)
        .neq("id", id)
        .limit(1);
      if (takenErr) return { error: takenErr.message };
      if (taken && taken.length > 0) return { error: `เลขที่เอกสาร ${newDocNo} มีอยู่ในระบบแล้ว กรุณาใช้เลขที่อื่น` };
      docNoToSave = newDocNo;
    }
  }

  const whtAmount = num(formData.get("wht_amount"));
  const existingWhtCertNo = str(formData.get("wht_cert_no"));
  const whtCertNo = whtAmount > 0 && !existingWhtCertNo ? await generateWhtCertNo(supabase) : existingWhtCertNo;

  const { error } = await supabase.rpc("update_petty_cash_transaction", {
    p_id: id,
    p_type: transactionType satisfies PettyCashTransactionType,
    p_amount: amount,
    p_description: description,
    p_category: str(formData.get("category")),
    p_biller_name: str(formData.get("biller_name")),
    p_job_no: allocations[0]?.jobNo ?? null,
    p_vat_amount: num(formData.get("vat_amount")),
    p_wht_amount: whtAmount,
    p_transaction_date: str(formData.get("transaction_date")) ?? new Date().toISOString().slice(0, 10),
    p_wht_rate: formData.get("wht_rate") ? num(formData.get("wht_rate")) : null,
    p_wht_form_type: whtFormType,
    p_wht_cert_no: whtCertNo,
    p_payee_tax_id: str(formData.get("payee_tax_id")),
    p_payee_address: str(formData.get("payee_address")),
    p_income_type: incomeType,
  });
  if (error) return { error: error.message };

  // Always rewritten on edit, so removing or changing a JOB takes effect.
  const allocError = await replaceJobAllocations(supabase, { column: "id", value: id }, allocations);
  if (allocError) return { error: `บันทึกรายการสำเร็จ แต่บันทึกการแบ่ง Job ไม่สำเร็จ: ${allocError}` };

  if (docNoToSave) {
    const { data: renamed, error: renameError } = await supabase
      .from("petty_cash_transactions")
      .update({ doc_no: docNoToSave })
      .eq("id", id)
      .select("id");
    if (renameError) {
      return {
        error: renameError.code === "23505"
          ? `เลขที่เอกสาร ${docNoToSave} มีอยู่ในระบบแล้ว กรุณาใช้เลขที่อื่น`
          : `บันทึกรายการสำเร็จ แต่เปลี่ยนเลขที่เอกสารไม่สำเร็จ: ${renameError.message}`,
      };
    }
    if (!renamed || renamed.length === 0) return { error: "บันทึกรายการสำเร็จ แต่ไม่มีสิทธิ์เปลี่ยนเลขที่เอกสาร" };
  }

  // Always written on edit (null when absent) so switching an entry from
  // ใช้จ่าย to เติมเงิน doesn't leave a stale base behind.
  const preVatError = await savePreVatAmount(supabase, { column: "id", value: id }, formData);
  if (preVatError) return { error: `บันทึกรายการสำเร็จ แต่บันทึกราคาก่อนภาษีไม่สำเร็จ: ${preVatError}` };

  const bucketError = await saveCostBucket(supabase, { column: "id", value: id }, formData);
  if (bucketError) return { error: `บันทึกรายการสำเร็จ แต่บันทึกประเภทต้นทุนไม่สำเร็จ: ${bucketError}` };

  revalidatePath("/dashboard/expenses/petty-cash");
  revalidatePath("/dashboard/expenses");
  return { error: null };
}

// ยกเลิก keeps the row on the ledger (unlike delete) but takes it out of
// everything that counts: the running balance is recomputed without it, and
// job cost / WHT certificates / printed reports skip it. Reversible.
export async function cancelPettyCashTransaction(id: string, cancelled: boolean) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถบันทึกได้ในโหมดทดลอง" };
  }

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("petty_cash_transactions")
    .update({ is_cancelled: cancelled, cancelled_at: cancelled ? new Date().toISOString() : null })
    .eq("id", id)
    .select("id");
  if (error) return { error: error.message };
  if (!data || data.length === 0) return { error: "ไม่มีสิทธิ์ยกเลิกรายการนี้" };

  const { error: recomputeError } = await supabase.rpc("recompute_petty_cash_balances");
  if (recomputeError) return { error: `บันทึกสถานะแล้ว แต่คำนวณยอดคงเหลือใหม่ไม่สำเร็จ: ${recomputeError.message}` };

  revalidatePath("/dashboard/expenses/petty-cash");
  revalidatePath("/dashboard/expenses");
  revalidatePath("/dashboard/project-sales");
  return { error: null };
}

export async function deletePettyCashTransaction(id: string) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถลบได้ในโหมดทดลอง" };
  }

  const supabase = await createClient();
  const { error } = await supabase.rpc("delete_petty_cash_transaction", { p_id: id });
  if (error) return { error: error.message };

  revalidatePath("/dashboard/expenses/wht-certificates");
  revalidatePath("/dashboard/expenses/petty-cash");
  revalidatePath("/dashboard/expenses");
  return { error: null };
}
