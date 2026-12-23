"use server";

import { revalidatePath } from "next/cache";
import { createClient, isSupabaseConfigured } from "@/lib/supabase/server";
import { logActivity } from "@/lib/activity-log";
import { getJobLinkedCostSummary } from "@/lib/data/project-sales";
import { getNextJobNo } from "@/lib/data/reference";
import { getQuotationForJobNo } from "@/lib/data/quotations";
import type { ProductionStatus } from "@/lib/types";
import { PRODUCTION_STATUSES } from "@/lib/types";
import { getJobNoError } from "@/lib/job-no";
import { isPaymentStatus } from "@/lib/payment-status";
import { moveJobDocumentsToCustomer } from "@/lib/move-job-documents-customer";

function friendlyProjectSaleError(message: string): string {
  if (message.includes("projects_job_no_key")) {
    return "บันทึกไม่สำเร็จ — เลขที่ JOB NO. นี้มีอยู่ในระบบแล้ว กรุณาตรวจสอบและใช้เลขที่อื่น";
  }
  return message;
}

function num(v: FormDataEntryValue | null): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function str(v: FormDataEntryValue | null): string | null {
  const s = String(v ?? "").trim();
  return s === "" ? null : s;
}

type ParsedForm = {
  ok: true;
  projectDate: string;
  jobNo: string | null;
  customerName: string;
  projectName: string;
  salesRepId: string;
  customerType: string;
  productionStatus: ProductionStatus | null;
  items: { category: string; amount: number }[];
  preVat: number;
  vat: number;
  total: number;
  costs: {
    material_cost: number;
    glue_cost: number;
    cutting_cost: number;
    install_cost: number;
    parking_cost: number;
    shipping_cost: number;
  };
  hasCosts: boolean;
  status: string;
  installment1Amount: number;
  installment2Amount: number;
  installment3Amount: number;
  whtAmount1: number;
  whtAmount2: number;
  whtAmount3: number;
  outstanding: number;
  billingNoteNo1: string | null;
  billingNoteDate1: string | null;
  invoiceNo1: string | null;
  paidDate1: string | null;
  taxInvoiceNo1: string | null;
  taxInvoiceDate1: string | null;
  receiptNo1: string | null;
  receivedDate1: string | null;
  billingNoteNo2: string | null;
  billingNoteDate2: string | null;
  invoiceNo2: string | null;
  paidDate2: string | null;
  taxInvoiceNo2: string | null;
  taxInvoiceDate2: string | null;
  receiptNo2: string | null;
  receivedDate2: string | null;
  billingNoteNo3: string | null;
  billingNoteDate3: string | null;
  invoiceNo3: string | null;
  paidDate3: string | null;
  taxInvoiceNo3: string | null;
  taxInvoiceDate3: string | null;
  receiptNo3: string | null;
  receivedDate3: string | null;
};

function parseForm(formData: FormData): { ok: false; error: string } | ParsedForm {
  const projectDate = str(formData.get("project_date")) ?? new Date().toISOString().slice(0, 10);
  const jobNo = str(formData.get("job_no"));
  // Server-side backstop matching the client-side check in
  // project-sale-form.tsx — never rejects a null/empty job_no here (edit
  // mode resubmits whatever the row already has), only a malformed one.
  if (jobNo) {
    const jobNoValidationError = getJobNoError(jobNo);
    if (jobNoValidationError) return { ok: false, error: jobNoValidationError };
  }
  const customerName = str(formData.get("customer_name"));
  const projectName = str(formData.get("project_name"));
  const salesRepId = str(formData.get("sales_rep_id"));
  const customerType = str(formData.get("customer_type"));
  const productionStatusRaw = str(formData.get("production_status"));
  const productionStatus =
    productionStatusRaw && PRODUCTION_STATUSES.includes(productionStatusRaw as ProductionStatus)
      ? (productionStatusRaw as ProductionStatus)
      : null;

  if (!customerName) return { ok: false, error: "กรุณากรอกชื่อลูกค้า" };
  if (!projectName) return { ok: false, error: "กรุณากรอกชื่องาน/โปรเจกต์" };
  if (!salesRepId) return { ok: false, error: "กรุณาเลือกเซลล์" };
  if (!customerType) return { ok: false, error: "กรุณาเลือกกลุ่มลูกค้า" };

  const itemCategories = formData.getAll("item_category");
  const itemAmounts = formData.getAll("item_amount");
  const items = itemCategories
    .map((category, i) => ({ category: String(category), amount: num(itemAmounts[i]) }))
    .filter((it) => it.category && it.amount > 0);

  if (items.length === 0) {
    return { ok: false, error: "กรุณาเพิ่มรายการสินค้าอย่างน้อย 1 รายการ" };
  }

  const preVat = Math.round(items.reduce((sum, it) => sum + it.amount, 0) * 100) / 100;
  const vat = Math.round(preVat * 0.07 * 100) / 100;
  const total = preVat + vat;

  const costs = {
    material_cost: num(formData.get("material_cost")),
    glue_cost: num(formData.get("glue_cost")),
    cutting_cost: num(formData.get("cutting_cost")),
    install_cost: num(formData.get("install_cost")),
    parking_cost: num(formData.get("parking_cost")),
    shipping_cost: num(formData.get("shipping_cost")),
  };
  const hasCosts = Object.values(costs).some((v) => v > 0);

  const status = str(formData.get("status"));
  if (!status || !isPaymentStatus(status)) {
    return { ok: false, error: "กรุณาเลือกสถานะการชำระเงิน (ถ้าเลือก \"ชำระมาแล้ว\" ใส่เปอร์เซ็นต์ระหว่าง 1–99)" };
  }

  const installment1Amount = num(formData.get("amount_1"));
  const installment2Amount = num(formData.get("amount_2"));
  const installment3Amount = num(formData.get("amount_3"));
  // Already withheld/settled via a WHT certificate, not cash — but not
  // still owed either (see project-sale-form.tsx's identical comment).
  const whtAmount1 = num(formData.get("wht_amount_1"));
  const whtAmount2 = num(formData.get("wht_amount_2"));
  const whtAmount3 = num(formData.get("wht_amount_3"));
  const receiptNo1 = str(formData.get("receipt_no_1"));
  const receiptNo2 = str(formData.get("receipt_no_2"));
  const receiptNo3 = str(formData.get("receipt_no_3"));
  // An installment only counts toward "paid" once its receipt number is
  // filled in AND สถานะ isn't still "รอชำระเงิน" — mirrors
  // project-sale-form.tsx's live preview (see comment there). สถานะ is the
  // override for customers who require an advance receipt before their own
  // payment cycle actually pays it (receipt number alone isn't proof money
  // arrived for them); an invoice number/amount alone still never counts.
  // A received installment's WHT amount counts too — it's settled via a
  // WHT certificate, not cash, but it's not still outstanding either.
  const isAwaitingPayment = status === "รอชำระเงิน";
  const paidAmount = isAwaitingPayment
    ? 0
    : (receiptNo1 ? installment1Amount + whtAmount1 : 0) +
      (receiptNo2 ? installment2Amount + whtAmount2 : 0) +
      (receiptNo3 ? installment3Amount + whtAmount3 : 0);
  // Not floored at 0 — a payment entered above the total is a real
  // overpayment the office needs to see and follow up on, not something to
  // silently hide behind a clean-looking ฿0. Snapped to exactly 0 when the
  // gap is sub-satang, since floating-point drift here can otherwise land on
  // -0 (e.g. Math.round(-0.4) === -0), which displays as a confusing "-0.00".
  const outstandingRaw = total - paidAmount;
  const outstanding = Math.abs(outstandingRaw) < 0.005 ? 0 : Math.round(outstandingRaw * 100) / 100;

  return {
    ok: true,
    projectDate,
    jobNo,
    customerName,
    projectName,
    salesRepId,
    customerType,
    productionStatus,
    items,
    preVat,
    vat,
    total,
    costs,
    hasCosts,
    status,
    installment1Amount,
    installment2Amount,
    installment3Amount,
    whtAmount1,
    whtAmount2,
    whtAmount3,
    outstanding,
    billingNoteNo1: str(formData.get("billing_note_no_1")),
    billingNoteDate1: str(formData.get("billing_note_date_1")),
    invoiceNo1: str(formData.get("invoice_no_1")),
    paidDate1: str(formData.get("paid_date_1")),
    taxInvoiceNo1: str(formData.get("tax_invoice_no_1")),
    taxInvoiceDate1: str(formData.get("tax_invoice_date_1")),
    receiptNo1,
    receivedDate1: str(formData.get("received_date_1")),
    billingNoteNo2: str(formData.get("billing_note_no_2")),
    billingNoteDate2: str(formData.get("billing_note_date_2")),
    invoiceNo2: str(formData.get("invoice_no_2")),
    paidDate2: str(formData.get("paid_date_2")),
    taxInvoiceNo2: str(formData.get("tax_invoice_no_2")),
    taxInvoiceDate2: str(formData.get("tax_invoice_date_2")),
    receiptNo2,
    receivedDate2: str(formData.get("received_date_2")),
    billingNoteNo3: str(formData.get("billing_note_no_3")),
    billingNoteDate3: str(formData.get("billing_note_date_3")),
    invoiceNo3: str(formData.get("invoice_no_3")),
    paidDate3: str(formData.get("paid_date_3")),
    taxInvoiceNo3: str(formData.get("tax_invoice_no_3")),
    taxInvoiceDate3: str(formData.get("tax_invoice_date_3")),
    receiptNo3,
    receivedDate3: str(formData.get("received_date_3")),
  };
}

export async function resolveCustomerId(
  supabase: Awaited<ReturnType<typeof createClient>>,
  customerName: string,
  customerType: string,
): Promise<{ customerId: string } | { error: string }> {
  // Match an existing customer by name (case-insensitive) so re-typing the same
  // name reuses their record instead of creating a duplicate; otherwise create one.
  const { data: existingCustomer, error: lookupErr } = await supabase
    .from("customers")
    .select("id")
    .ilike("name", customerName)
    .limit(1)
    .maybeSingle();
  if (lookupErr) return { error: `ค้นหาลูกค้าไม่สำเร็จ: ${lookupErr.message}` };

  if (existingCustomer?.id) return { customerId: existingCustomer.id };

  const { data: newCustomer, error: customerErr } = await supabase
    .from("customers")
    .insert({ name: customerName, customer_type: customerType })
    .select("id")
    .single();
  if (customerErr) return { error: `สร้างลูกค้าใหม่ไม่สำเร็จ: ${customerErr.message}` };
  return { customerId: newCustomer.id };
}

function buildPayments(projectId: string, parsed: ParsedForm) {
  const payments = [];
  if (parsed.installment1Amount > 0 || parsed.invoiceNo1 || parsed.billingNoteNo1) {
    payments.push({
      project_id: projectId,
      billing_note_no: parsed.billingNoteNo1,
      billing_note_date: parsed.billingNoteDate1,
      invoice_no: parsed.invoiceNo1,
      installment_no: 1,
      amount: parsed.installment1Amount,
      wht_amount: parsed.whtAmount1,
      paid_date: parsed.paidDate1,
      tax_invoice_no: parsed.taxInvoiceNo1,
      tax_invoice_date: parsed.taxInvoiceDate1,
      receipt_no: parsed.receiptNo1,
      received_date: parsed.receivedDate1,
      status: parsed.status,
      outstanding_amount: parsed.outstanding,
    });
  }
  if (parsed.installment2Amount > 0 || parsed.invoiceNo2 || parsed.billingNoteNo2) {
    payments.push({
      project_id: projectId,
      billing_note_no: parsed.billingNoteNo2,
      billing_note_date: parsed.billingNoteDate2,
      invoice_no: parsed.invoiceNo2,
      installment_no: 2,
      amount: parsed.installment2Amount,
      wht_amount: parsed.whtAmount2,
      paid_date: parsed.paidDate2,
      tax_invoice_no: parsed.taxInvoiceNo2,
      tax_invoice_date: parsed.taxInvoiceDate2,
      receipt_no: parsed.receiptNo2,
      received_date: parsed.receivedDate2,
      status: parsed.status,
      outstanding_amount: parsed.outstanding,
    });
  }
  if (parsed.installment3Amount > 0 || parsed.invoiceNo3 || parsed.billingNoteNo3) {
    payments.push({
      project_id: projectId,
      billing_note_no: parsed.billingNoteNo3,
      billing_note_date: parsed.billingNoteDate3,
      invoice_no: parsed.invoiceNo3,
      installment_no: 3,
      amount: parsed.installment3Amount,
      wht_amount: parsed.whtAmount3,
      paid_date: parsed.paidDate3,
      tax_invoice_no: parsed.taxInvoiceNo3,
      tax_invoice_date: parsed.taxInvoiceDate3,
      receipt_no: parsed.receiptNo3,
      received_date: parsed.receivedDate3,
      status: parsed.status,
      outstanding_amount: parsed.outstanding,
    });
  }
  return payments;
}

// Thin server-action wrapper so the create form (client component) can
// re-fetch a fresh suggested JOB NO. right after a successful save — the
// one computed server-side when the page first loaded is now taken.
export async function getSuggestedJobNo(): Promise<string> {
  return getNextJobNo();
}

export async function getJobLinkedCostSuggestion(jobNo: string) {
  if (!isSupabaseConfigured()) return { error: "ยังไม่ได้ตั้งค่า Supabase", summary: null };
  if (!jobNo.trim()) return { error: "กรุณาเลือก JOB NO. ก่อน", summary: null };

  const summary = await getJobLinkedCostSummary(jobNo);
  if (summary.requisitions.length === 0 && summary.vouchers.length === 0 && summary.pettyCash.length === 0) {
    return { error: `ไม่พบใบเบิก/Payment Voucher/เงินสดย่อยที่ผูก JOB NO. "${jobNo.trim()}"`, summary: null };
  }
  return { error: null, summary };
}

// The job's quotation as it is now — read only; nothing on the job changes until
// the form is saved.
export async function fetchQuotationForJob(jobNo: string) {
  if (!isSupabaseConfigured()) return { error: "ยังไม่ได้ตั้งค่า Supabase", quotation: null };
  const quotation = await getQuotationForJobNo(jobNo);
  if (!quotation) return { error: `ไม่พบใบเสนอราคาที่มีเลข JOB "${jobNo.trim()}"`, quotation: null };
  return { error: null, quotation };
}

export async function createProjectSale(formData: FormData) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถบันทึกได้ในโหมดทดลอง" };
  }

  const parsed = parseForm(formData);
  if (!parsed.ok) return { error: parsed.error };

  const supabase = await createClient();

  const customerResult = await resolveCustomerId(supabase, parsed.customerName, parsed.customerType);
  if ("error" in customerResult) return { error: customerResult.error };

  const { data: project, error: projectErr } = await supabase
    .from("projects")
    .insert({
      job_no: parsed.jobNo,
      project_date: parsed.projectDate,
      customer_id: customerResult.customerId,
      project_name: parsed.projectName,
      sales_rep_id: parsed.salesRepId,
      customer_type: parsed.customerType,
      production_status: parsed.productionStatus,
      payment_status: parsed.status,
      stage_percent: 100,
      pre_vat: parsed.preVat,
      vat: parsed.vat,
    })
    .select("id")
    .single();

  if (projectErr) return { error: friendlyProjectSaleError(projectErr.message) };

  const { error: itemsErr } = await supabase
    .from("project_items")
    .insert(parsed.items.map((it) => ({ project_id: project.id, product_category: it.category, amount: it.amount })));
  if (itemsErr) return { error: `บันทึกรายการสินค้าไม่สำเร็จ: ${itemsErr.message}` };

  if (parsed.hasCosts) {
    const { error: costErr } = await supabase.from("project_costs").insert({ ...parsed.costs, project_id: project.id });
    if (costErr) return { error: `บันทึกต้นทุนไม่สำเร็จ: ${costErr.message}` };
  }

  const payments = buildPayments(project.id, parsed);
  if (payments.length > 0) {
    const { error: payErr } = await supabase.from("payments").insert(payments);
    if (payErr) return { error: `บันทึกการชำระเงินไม่สำเร็จ: ${payErr.message}` };
  }

  revalidatePath("/dashboard/project-sales");
  revalidatePath("/dashboard/sales");
  return { error: null };
}

export async function updateProjectSale(projectId: string, formData: FormData) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถบันทึกได้ในโหมดทดลอง" };
  }

  const parsed = parseForm(formData);
  if (!parsed.ok) return { error: parsed.error };

  const supabase = await createClient();

  const customerResult = await resolveCustomerId(supabase, parsed.customerName, parsed.customerType);
  if ("error" in customerResult) return { error: customerResult.error };

  // The customer before this edit, to tell whether it was changed (see the
  // billing documents move below).
  const { data: before } = await supabase.from("projects").select("customer_id, job_no").eq("id", projectId).maybeSingle();

  const { error: projectErr } = await supabase
    .from("projects")
    .update({
      project_date: parsed.projectDate,
      customer_id: customerResult.customerId,
      project_name: parsed.projectName,
      sales_rep_id: parsed.salesRepId,
      customer_type: parsed.customerType,
      production_status: parsed.productionStatus,
      payment_status: parsed.status,
      pre_vat: parsed.preVat,
      vat: parsed.vat,
    })
    .eq("id", projectId);
  if (projectErr) return { error: friendlyProjectSaleError(projectErr.message) };

  // The customer of this JOB was changed: the billing documents already
  // issued for it (ใบแจ้งหนี้ / ใบวางบิล / ใบกำกับภาษี / ใบเสร็จ) follow it.
  if (before && before.customer_id !== customerResult.customerId) {
    const jobNo = (before.job_no as string | null) ?? parsed.jobNo ?? null;
    const { moved } = await moveJobDocumentsToCustomer(supabase, { jobNo, customerId: customerResult.customerId });
    if (moved > 0) await logActivity("เปลี่ยนลูกค้าของเอกสารตาม JOB", `${jobNo ?? ""} → ${parsed.customerName} (${moved} เอกสาร)`);
    revalidatePath("/dashboard/billing-documents", "layout");
  }

  const { error: deleteItemsErr } = await supabase.from("project_items").delete().eq("project_id", projectId);
  if (deleteItemsErr) return { error: `ลบรายการสินค้าเดิมไม่สำเร็จ: ${deleteItemsErr.message}` };
  const { error: itemsErr } = await supabase
    .from("project_items")
    .insert(parsed.items.map((it) => ({ project_id: projectId, product_category: it.category, amount: it.amount })));
  if (itemsErr) return { error: `บันทึกรายการสินค้าไม่สำเร็จ: ${itemsErr.message}` };

  const { error: deleteCostsErr } = await supabase.from("project_costs").delete().eq("project_id", projectId);
  if (deleteCostsErr) return { error: `ลบต้นทุนเดิมไม่สำเร็จ: ${deleteCostsErr.message}` };
  if (parsed.hasCosts) {
    const { error: costErr } = await supabase.from("project_costs").insert({ ...parsed.costs, project_id: projectId });
    if (costErr) return { error: `บันทึกต้นทุนไม่สำเร็จ: ${costErr.message}` };
  }

  // Installments are updated in place by slot, NOT deleted and re-inserted:
  // a payments row carries links this form knows nothing about —
  // source_quotation_id/source_tax_invoice_id (how a later edit of the
  // ใบกำกับภาษี/ใบเสร็จ finds the installment it owns) and the FK that
  // billing_note_items.payment_id points at (set null on delete). Recreating
  // the rows dropped all of that, so the next edit of such a document found
  // no installment of its own and added a duplicate งวด.
  const { data: existingPayments, error: existingPaymentsErr } = await supabase
    .from("payments")
    .select("id, installment_no")
    .eq("project_id", projectId);
  if (existingPaymentsErr) return { error: `ดึงข้อมูลการชำระเงินเดิมไม่สำเร็จ: ${existingPaymentsErr.message}` };
  const existingIdBySlot = new Map((existingPayments ?? []).map((p) => [p.installment_no as number, p.id as string]));

  const payments = buildPayments(projectId, parsed);
  const keptSlots = new Set(payments.map((p) => p.installment_no));
  const removedIds = (existingPayments ?? []).filter((p) => !keptSlots.has(p.installment_no)).map((p) => p.id as string);
  if (removedIds.length > 0) {
    const { error: deletePaymentsErr } = await supabase.from("payments").delete().in("id", removedIds);
    if (deletePaymentsErr) return { error: `ลบข้อมูลการชำระเงินเดิมไม่สำเร็จ: ${deletePaymentsErr.message}` };
  }
  for (const payment of payments) {
    const existingId = existingIdBySlot.get(payment.installment_no);
    const { error: payErr } = existingId
      ? await supabase.from("payments").update(payment).eq("id", existingId)
      : await supabase.from("payments").insert(payment);
    if (payErr) return { error: `บันทึกการชำระเงินไม่สำเร็จ: ${payErr.message}` };
  }

  revalidatePath(`/dashboard/project-sales/edit/${parsed.jobNo ?? ""}`);
  revalidatePath("/dashboard/project-sales");
  revalidatePath("/dashboard/sales");
  return { error: null };
}

export async function setProjectCancelled(projectId: string, jobNo: string | null, cancelled: boolean) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถบันทึกได้ในโหมดทดลอง" };
  }

  const supabase = await createClient();
  const { error } = await supabase.from("projects").update({ is_cancelled: cancelled }).eq("id", projectId);
  if (error) return { error: error.message };

  await logActivity(cancelled ? "ยกเลิกงาน" : "กู้คืนงาน", jobNo);
  revalidatePath(`/dashboard/project-sales/edit/${jobNo ?? ""}`);
  revalidatePath("/dashboard/project-sales");
  revalidatePath("/dashboard/sales");
  return { error: null };
}

export async function deleteProjectSale(projectId: string) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถลบได้ในโหมดทดลอง" };
  }

  const supabase = await createClient();
  const { data: project } = await supabase.from("projects").select("job_no").eq("id", projectId).single();
  const { error } = await supabase.from("projects").delete().eq("id", projectId);
  if (error) return { error: error.message };

  await logActivity("ลบงาน", project?.job_no ?? null);
  revalidatePath("/dashboard/project-sales");
  revalidatePath("/dashboard/sales");
  return { error: null };
}
