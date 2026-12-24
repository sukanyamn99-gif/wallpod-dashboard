import { createClient, isSupabaseConfigured } from "@/lib/supabase/server";
import { getProductCategories } from "@/lib/data/reference";
import { yearRange } from "@/lib/work-year";
import { jobCostAmount } from "@/lib/payment-voucher-jobs";
import { bucketForCategory, COST_BUCKET_ORDER, isCostBucket, type CostBucket, type CostEntry } from "@/lib/job-cost-buckets";
import type { ProjectSaleInitialData } from "@/app/dashboard/project-sales/project-sale-form";
import type { IncentiveInstallment, ProductCategory } from "@/lib/types";

export interface ProjectDetail {
  id: string;
  isCancelled: boolean;
  initialData: ProjectSaleInitialData;
}

export interface FullProjectRow {
  id: string;
  jobNo: string | null;
  projectDate: string;
  customerName: string;
  projectName: string;
  salesRepName: string;
  customerType: string;
  isCancelled: boolean;
  productionStatus: string | null;
  itemsByCategory: Record<ProductCategory, number>;
  preVat: number;
  vat: number;
  total: number;
  costs: {
    material: number;
    glue: number;
    cutting: number;
    install: number;
    parking: number;
    shipping: number;
    // Sum of stock requisitions + Payment Vouchers + petty-cash "ใช้จ่าย"
    // transactions tagged with this job's JOB NO. — computed live from
    // those tables' own job_no column, not stored back onto project_costs,
    // so an edited/deleted requisition or voucher is reflected immediately
    // without a sync step. See getJobLinkedCosts() below.
    linked: number;
    totalCost: number;
    // Everything behind each column above (and "other", which has no column
    // but still counts in totalCost): the hand-keyed amount plus each
    // pulled-in document, so the report can show WHY a figure is what it is.
    breakdown: Record<CostBucket, CostEntry[]>;
  } | null;
  profit: number | null;
  billingNoteNo1: string | null;
  billingNoteDate1: string | null;
  invoiceNo1: string | null;
  taxInvoiceNo1: string | null;
  amount1: number | null;
  paidDate1: string | null;
  receiptNo1: string | null;
  receivedDate1: string | null;
  billingNoteNo2: string | null;
  billingNoteDate2: string | null;
  invoiceNo2: string | null;
  taxInvoiceNo2: string | null;
  amount2: number | null;
  paidDate2: string | null;
  receiptNo2: string | null;
  receivedDate2: string | null;
  billingNoteNo3: string | null;
  billingNoteDate3: string | null;
  invoiceNo3: string | null;
  taxInvoiceNo3: string | null;
  amount3: number | null;
  paidDate3: string | null;
  receiptNo3: string | null;
  receivedDate3: string | null;
  status: string | null;
  outstanding: number | null;
  // The payment status saved on the job itself — the only record of it for a
  // job with no installment yet (no invoice opened), where `status` is null.
  savedPaymentStatus: string | null;
}

export interface FullProjectReport {
  categories: string[];
  rows: FullProjectRow[];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

// One job's up-to-3 payment installments, each with its own invoice/receipt
// number and paid amount — shared by the Incentive and Commission reports,
// both of which print every installment a job was actually billed/received
// in, not just one collapsed invoice/receipt number per job. Prefers the
// ใบกำกับภาษี number over the plain ใบแจ้งหนี้ one per slot, since a job
// billed via source_tax_invoice_id sync only ever gets tax_invoice_no set.
// The date shown is received_date (paired with receipt_no) — paid_date is
// really the invoice/document issue date, not when the money came in, so
// using it here left "วันที่รับชำระ" blank on jobs that only ever had
// received_date set (the common case for a receipt-driven installment).
export function buildPaymentInstallments(row: FullProjectRow): IncentiveInstallment[] {
  const raw = [
    { amount: row.amount1, invoiceNo: row.taxInvoiceNo1 ?? row.invoiceNo1, receivedDate: row.receivedDate1, receiptNo: row.receiptNo1 },
    { amount: row.amount2, invoiceNo: row.taxInvoiceNo2 ?? row.invoiceNo2, receivedDate: row.receivedDate2, receiptNo: row.receiptNo2 },
    { amount: row.amount3, invoiceNo: row.taxInvoiceNo3 ?? row.invoiceNo3, receivedDate: row.receivedDate3, receiptNo: row.receiptNo3 },
  ].filter((r) => r.amount != null && r.amount > 0) as { amount: number; invoiceNo: string | null; receivedDate: string | null; receiptNo: string | null }[];

  const total = raw.reduce((sum, r) => sum + r.amount, 0);
  return raw.map((r, i) => ({
    label: `งวดที่ ${i + 1}`,
    percentOfTotal: total > 0 ? round2((r.amount / total) * 100) : 0,
    amountWithVat: r.amount,
    invoiceNo: r.invoiceNo,
    receivedDate: r.receivedDate,
    receiptNo: r.receiptNo,
  }));
}

// Sums, per JOB NO., every stock requisition + Payment Voucher + petty-cash
// "ใช้จ่าย" (expense) transaction tagged with that job — the three places
// job_no is now a real dropdown constrained to actual jobs (see
// JobNoSelect), so a typo can no longer silently exclude an expense here.
// A petty-cash "topup" replenishes the fund rather than spending against a
// job, so only 'expense' rows count. Aggregated in JS (not SQL) to match
// this app's existing convention (e.g. GP Dashboard) rather than adding a
// database view for a 3-table sum.
async function getJobLinkedCosts(
  supabase: Awaited<ReturnType<typeof createClient>>,
): Promise<Map<string, (CostEntry & { bucket: CostBucket })[]>> {
  const [requisitionItems, vouchers, pettyCash] = await Promise.all([
    // Requisitions submitted before unit_cost was snapshotted at withdrawal
    // time default to 0 — those fall back to the product's CURRENT
    // weighted-average cost (an approximation) rather than being silently
    // under-counted, same convention as elsewhere in this app.
    supabase
      .from("stock_requisition_items")
      .select("quantity, unit_cost, cost_bucket, stock_product_id, stock_products(unit_cost), stock_requisitions(job_no, doc_no)"),
    // One voucher can be split across several JOBs — each JOB's cost is its
    // own allocated share (payment_voucher_job_allocations), not the whole
    // voucher amount against a single job_no.
    // A VAT-inclusive voucher counts its pre-VAT amount (jobCostAmount).
    supabase.from("payment_voucher_job_allocations").select("job_no, amount, payment_vouchers(doc_no, category, vat_included, cost_bucket)"),
    // One expense can be split across several JOBs — each JOB's cost is its own
    // allocated share (petty_cash_job_allocations), same as vouchers above.
    supabase
      .from("petty_cash_job_allocations")
      .select("job_no, amount, petty_cash_transactions!inner(doc_no, category, cost_bucket, transaction_type, is_cancelled)")
      .eq("petty_cash_transactions.transaction_type", "expense")
      .eq("petty_cash_transactions.is_cancelled", false),
  ]);
  if (requisitionItems.error) throw requisitionItems.error;
  if (vouchers.error) throw vouchers.error;
  if (pettyCash.error) throw pettyCash.error;

  // One entry per document (a requisition's items are summed into one
  // entry) with the cost bucket it belongs to — see job-cost-buckets.ts.
  const entries = new Map<string, (CostEntry & { bucket: CostBucket })[]>();
  const add = (jobNo: string | null | undefined, entry: CostEntry & { bucket: CostBucket }) => {
    const key = jobNo?.trim();
    if (!key) return;
    const list = entries.get(key) ?? [];
    list.push(entry);
    entries.set(key, list);
  };

  const requisitionTotals = new Map<string, { jobNo: string | null; docNo: string; bucket: CostBucket; amount: number }>();
  for (const row of requisitionItems.data ?? []) {
    const header = row.stock_requisitions as unknown as { job_no: string | null; doc_no: string } | null;
    const snapshotCost = Number(row.unit_cost);
    // @ts-expect-error -- Supabase types the joined relation loosely here
    const liveCost = row.stock_products?.unit_cost;
    const unitCost = snapshotCost > 0 ? snapshotCost : liveCost;
    if (unitCost == null || !header) continue;
    // One entry per requisition AND bucket — a requisition can carry both
    // ค่าวัสดุ and ค่ากาว lines.
    const bucket: CostBucket = row.cost_bucket === "glue" ? "glue" : "material";
    const key = `${header.job_no ?? ""}|${header.doc_no}|${bucket}`;
    const prior = requisitionTotals.get(key) ?? { jobNo: header.job_no, docNo: header.doc_no, bucket, amount: 0 };
    prior.amount += Number(row.quantity) * Number(unitCost);
    requisitionTotals.set(key, prior);
  }
  for (const r of requisitionTotals.values()) {
    add(r.jobNo, { source: "requisition", docNo: r.docNo, detail: null, amount: r.amount, bucket: r.bucket });
  }
  for (const row of vouchers.data ?? []) {
    // @ts-expect-error -- Supabase types the joined relation loosely here
    const voucher = row.payment_vouchers as { doc_no: string; category: string | null; vat_included: boolean; cost_bucket: string | null } | null;
    add(row.job_no, {
      source: "voucher",
      docNo: voucher?.doc_no ?? null,
      detail: voucher?.category ?? null,
      amount: jobCostAmount(Number(row.amount), !!voucher?.vat_included),
      // The explicit ประเภทต้นทุน wins; rows saved before it existed fall
      // back to the keyword match on the free-text category.
      bucket: isCostBucket(voucher?.cost_bucket) ? voucher.cost_bucket : bucketForCategory(voucher?.category),
    });
  }
  for (const row of pettyCash.data ?? []) {
    // @ts-expect-error -- Supabase types the joined relation loosely here
    const t = row.petty_cash_transactions as { doc_no: string; category: string | null; cost_bucket: string | null } | null;
    add(row.job_no, {
      source: "pettyCash",
      docNo: t?.doc_no ?? null,
      detail: t?.category ?? null,
      amount: Number(row.amount),
      bucket: isCostBucket(t?.cost_bucket) ? t.cost_bucket : bucketForCategory(t?.category),
    });
  }

  return entries;
}

/**
 * Every column from the original Excel tracking sheet, one row per project.
 * Shared by the on-screen report table (shows cancelled jobs too) and the
 * Excel export route (excludes them) — callers filter `isCancelled` as needed.
 *
 * `categories` is the union of the live product_categories list and every
 * product_category value actually present in project_items — so a renamed
 * or deleted category never makes its historical items silently drop off
 * the report/export; it just keeps its own column under its old name.
 */
export async function getFullProjectReport(year: number | null = null): Promise<FullProjectReport> {
  if (!isSupabaseConfigured()) return { categories: [], rows: [] };

  const supabase = await createClient();

  // One round trip: PostgREST embeds project_items/project_costs/payments
  // via their project_id foreign keys instead of fetching each table
  // separately and joining client-side — this used to be 2 sequential
  // round trips (projects, then Promise.all of the child tables), which
  // mattered a lot more before the Vercel function was colocated with
  // Supabase, but still adds up since this function backs 4 different pages.
  const [{ data: projects, error: projectsErr }, liveCategories, jobLinkedCosts] = await Promise.all([
    (() => {
      const query = supabase
        .from("projects")
        .select(
          "id, job_no, project_date, project_name, customer_type, pre_vat, vat, total, is_cancelled, production_status, payment_status, customers(name), sales_reps(name), project_items(product_category, amount), project_costs(material_cost, glue_cost, cutting_cost, install_cost, parking_cost, shipping_cost, total_cost), payments(invoice_no, tax_invoice_no, installment_no, amount, paid_date, status, outstanding_amount, receipt_no, received_date, billing_note_no, billing_note_date)",
        );
      // Only the chosen year's jobs (by project date); null = every year.
      const range = yearRange(year);
      return (range ? query.gte("project_date", range.from).lt("project_date", range.to) : query)
        .order("project_date", { ascending: false })
        .order("installment_no", { foreignTable: "payments", ascending: true });
    })(),
    getProductCategories(),
    getJobLinkedCosts(supabase),
  ]);
  if (projectsErr) throw projectsErr;

  type EmbeddedItem = { product_category: string; amount: number };
  type EmbeddedCosts = {
    material_cost: number;
    glue_cost: number;
    cutting_cost: number;
    install_cost: number;
    parking_cost: number;
    shipping_cost: number;
    total_cost: number;
  };
  type EmbeddedPayment = {
    invoice_no: string | null;
    tax_invoice_no: string | null;
    installment_no: number;
    amount: number;
    paid_date: string | null;
    status: string | null;
    outstanding_amount: number;
    receipt_no: string | null;
    received_date: string | null;
    billing_note_no: string | null;
    billing_note_date: string | null;
  };

  const categorySet = new Set(liveCategories.map((c) => c.name));
  for (const p of projects ?? []) {
    for (const it of (p.project_items as unknown as EmbeddedItem[]) ?? []) categorySet.add(it.product_category);
  }
  const categories = Array.from(categorySet).sort();

  const rows = (projects ?? []).map((p) => {
    const projectItems = (p.project_items as unknown as EmbeddedItem[]) ?? [];
    const projectCosts = (p.project_costs as unknown as EmbeddedCosts | null) ?? null;
    const projectPayments = (p.payments as unknown as EmbeddedPayment[]) ?? [];
    const payment1 = projectPayments.find((pay) => pay.installment_no === 1);
    const payment2 = projectPayments.find((pay) => pay.installment_no === 2);
    const payment3 = projectPayments.find((pay) => pay.installment_no === 3);

    const itemsByCategory = Object.fromEntries(
      categories.map((cat) => [
        cat,
        Number(projectItems.find((it) => it.product_category === cat)?.amount ?? 0),
      ]),
    ) as Record<ProductCategory, number>;

    const linkedEntries = jobLinkedCosts.get((p.job_no ?? "").trim()) ?? [];
    const linkedCost = linkedEntries.reduce((sum, e) => sum + e.amount, 0);
    // A job with linked costs but no manually-entered project_costs row
    // still counts as "costed" — otherwise tagging a requisition/voucher to
    // a job would silently do nothing until someone also fills the manual
    // cost form, which defeats the point of tagging it in the first place.
    // Each column = the hand-keyed amount + every pulled-in document of that
    // bucket, with the pieces kept in `breakdown` for the click-to-see detail.
    const breakdown = Object.fromEntries(COST_BUCKET_ORDER.map((b) => [b, [] as CostEntry[]])) as Record<CostBucket, CostEntry[]>;
    const manualByBucket: Partial<Record<CostBucket, number>> = {
      material: Number(projectCosts?.material_cost ?? 0),
      glue: Number(projectCosts?.glue_cost ?? 0),
      cutting: Number(projectCosts?.cutting_cost ?? 0),
      install: Number(projectCosts?.install_cost ?? 0),
      parking: Number(projectCosts?.parking_cost ?? 0),
      shipping: Number(projectCosts?.shipping_cost ?? 0),
    };
    for (const [bucket, amount] of Object.entries(manualByBucket) as [CostBucket, number][]) {
      if (amount > 0) breakdown[bucket].push({ source: "manual", docNo: null, detail: null, amount });
    }
    for (const e of linkedEntries) breakdown[e.bucket].push({ source: e.source, docNo: e.docNo, detail: e.detail, amount: e.amount });
    const bucketTotal = (b: CostBucket) => breakdown[b].reduce((sum, e) => sum + e.amount, 0);
    const costs2 =
      projectCosts || linkedCost > 0
        ? {
            material: bucketTotal("material"),
            glue: bucketTotal("glue"),
            cutting: bucketTotal("cutting"),
            install: bucketTotal("install"),
            parking: bucketTotal("parking"),
            shipping: bucketTotal("shipping"),
            linked: linkedCost,
            totalCost: Number(projectCosts?.total_cost ?? 0) + linkedCost,
            breakdown,
          }
        : null;

    return {
      id: p.id,
      jobNo: p.job_no,
      projectDate: p.project_date,
      // @ts-expect-error -- Supabase types the joined relation loosely here
      customerName: p.customers?.name ?? "",
      projectName: p.project_name,
      // @ts-expect-error -- Supabase types the joined relation loosely here
      salesRepName: p.sales_reps?.name ?? "",
      customerType: p.customer_type,
      isCancelled: p.is_cancelled,
      productionStatus: p.production_status,
      itemsByCategory,
      preVat: Number(p.pre_vat),
      vat: Number(p.vat),
      total: Number(p.total),
      costs: costs2,
      profit: costs2 ? Number(p.pre_vat) - costs2.totalCost : null,
      billingNoteNo1: payment1?.billing_note_no ?? null,
      billingNoteDate1: payment1?.billing_note_date ?? null,
      invoiceNo1: payment1?.invoice_no ?? null,
      taxInvoiceNo1: payment1?.tax_invoice_no ?? null,
      amount1: payment1 ? Number(payment1.amount) : null,
      paidDate1: payment1?.paid_date ?? null,
      receiptNo1: payment1?.receipt_no ?? null,
      receivedDate1: payment1?.received_date ?? null,
      billingNoteNo2: payment2?.billing_note_no ?? null,
      billingNoteDate2: payment2?.billing_note_date ?? null,
      invoiceNo2: payment2?.invoice_no ?? null,
      taxInvoiceNo2: payment2?.tax_invoice_no ?? null,
      amount2: payment2 ? Number(payment2.amount) : null,
      paidDate2: payment2?.paid_date ?? null,
      receiptNo2: payment2?.receipt_no ?? null,
      receivedDate2: payment2?.received_date ?? null,
      billingNoteNo3: payment3?.billing_note_no ?? null,
      billingNoteDate3: payment3?.billing_note_date ?? null,
      invoiceNo3: payment3?.invoice_no ?? null,
      taxInvoiceNo3: payment3?.tax_invoice_no ?? null,
      amount3: payment3 ? Number(payment3.amount) : null,
      paidDate3: payment3?.paid_date ?? null,
      receiptNo3: payment3?.receipt_no ?? null,
      receivedDate3: payment3?.received_date ?? null,
      // A job with no installment yet (no invoice opened) has no payment row
      // to carry a status, so fall back to the one saved on the job itself; a
      // job marked "รอชำระเงิน" that way still owes its whole total.
      status: payment1?.status ?? payment2?.status ?? payment3?.status ?? (p.payment_status as string | null) ?? null,
      outstanding:
        payment1 ? Number(payment1.outstanding_amount)
        : payment2 ? Number(payment2.outstanding_amount)
        : payment3 ? Number(payment3.outstanding_amount)
        : p.payment_status === "รอชำระเงิน" ? Number(p.total)
        : null,
      savedPaymentStatus: (p.payment_status as string | null) ?? null,
    };
  });

  return { categories, rows };
}

export interface JobLinkedCostDocument {
  docNo: string;
  amount: number;
}

export interface JobLinkedCostSummary {
  requisitions: JobLinkedCostDocument[];
  vouchers: JobLinkedCostDocument[];
  pettyCash: JobLinkedCostDocument[];
  total: number;
}

// Single-job breakdown behind the "ดูต้นทุนที่ผูกกับ JOB นี้" read-only
// panel on the cost form — this total is already folded into totalCost by
// getFullProjectReport() automatically, so this exists purely to show
// accounting *why* the number is what it is (each contributing document,
// by its own doc no.), never to be copied into a manual cost field (that
// would double-count it).
export async function getJobLinkedCostSummary(jobNo: string): Promise<JobLinkedCostSummary> {
  const empty: JobLinkedCostSummary = { requisitions: [], vouchers: [], pettyCash: [], total: 0 };
  const trimmed = jobNo.trim();
  if (!trimmed || !isSupabaseConfigured()) return empty;

  const supabase = await createClient();
  const [requisitionsRes, vouchersRes, pettyCashRes] = await Promise.all([
    supabase
      .from("stock_requisitions")
      .select("doc_no, stock_requisition_items(quantity, unit_cost, stock_product_id, stock_products(unit_cost))")
      .eq("job_no", trimmed),
    supabase
      .from("payment_voucher_job_allocations")
      .select("amount, payment_vouchers(doc_no, vat_included)")
      .eq("job_no", trimmed),
    supabase
      .from("petty_cash_job_allocations")
      .select("amount, petty_cash_transactions!inner(doc_no, transaction_type, is_cancelled)")
      .eq("job_no", trimmed)
      .eq("petty_cash_transactions.transaction_type", "expense")
      .eq("petty_cash_transactions.is_cancelled", false),
  ]);
  if (requisitionsRes.error) throw requisitionsRes.error;
  if (vouchersRes.error) throw vouchersRes.error;
  if (pettyCashRes.error) throw pettyCashRes.error;

  // Same live-cost fallback as getJobLinkedCosts() for requisitions
  // submitted before unit_cost was snapshotted at withdrawal time.
  const requisitions: JobLinkedCostDocument[] = (requisitionsRes.data ?? []).map((req) => {
    let amount = 0;
    for (const item of req.stock_requisition_items ?? []) {
      const snapshotCost = Number(item.unit_cost);
      // @ts-expect-error -- Supabase types the joined relation loosely here
      const liveCost = item.stock_products?.unit_cost;
      const unitCost = snapshotCost > 0 ? snapshotCost : liveCost;
      if (unitCost == null) continue;
      amount += Number(item.quantity) * Number(unitCost);
    }
    return { docNo: req.doc_no, amount };
  });
  const vouchers: JobLinkedCostDocument[] = (vouchersRes.data ?? []).map((v) => ({
    // @ts-expect-error -- Supabase types the joined relation loosely here
    docNo: (v.payment_vouchers as { doc_no: string } | null)?.doc_no ?? "",
    // @ts-expect-error -- Supabase types the joined relation loosely here
    amount: jobCostAmount(Number(v.amount), !!(v.payment_vouchers as { vat_included: boolean } | null)?.vat_included),
  }));
  const pettyCash: JobLinkedCostDocument[] = (pettyCashRes.data ?? []).map((a) => ({
    // @ts-expect-error -- Supabase types the joined relation loosely here
    docNo: (a.petty_cash_transactions as { doc_no: string } | null)?.doc_no ?? "",
    amount: Number(a.amount),
  }));

  const total =
    requisitions.reduce((sum, d) => sum + d.amount, 0) +
    vouchers.reduce((sum, d) => sum + d.amount, 0) +
    pettyCash.reduce((sum, d) => sum + d.amount, 0);

  return { requisitions, vouchers, pettyCash, total };
}

export async function getProjectByJobNo(jobNo: string): Promise<ProjectDetail | null> {
  if (!isSupabaseConfigured()) return null;

  const supabase = await createClient();

  // One round trip via PostgREST embedding instead of fetching the project
  // then its children separately — same optimization as getFullProjectReport().
  const { data: project, error: projectErr } = await supabase
    .from("projects")
    .select(
      "id, job_no, project_date, customer_id, project_name, sales_rep_id, customer_type, pre_vat, vat, is_cancelled, production_status, payment_status, customers(name), project_items(product_category, amount), project_costs(material_cost, glue_cost, cutting_cost, install_cost, parking_cost, shipping_cost), payments(invoice_no, installment_no, amount, wht_amount, paid_date, status, receipt_no, received_date, billing_note_no, billing_note_date, tax_invoice_no, tax_invoice_date)",
    )
    .eq("job_no", jobNo)
    .order("installment_no", { foreignTable: "payments", ascending: true })
    .maybeSingle();
  if (projectErr) throw projectErr;
  if (!project) return null;

  type EmbeddedItem = { product_category: string; amount: number };
  type EmbeddedCosts = {
    material_cost: number;
    glue_cost: number;
    cutting_cost: number;
    install_cost: number;
    parking_cost: number;
    shipping_cost: number;
  };
  type EmbeddedPayment = {
    invoice_no: string | null;
    installment_no: number;
    amount: number;
    wht_amount: number;
    paid_date: string | null;
    status: string | null;
    receipt_no: string | null;
    received_date: string | null;
    billing_note_no: string | null;
    billing_note_date: string | null;
    tax_invoice_no: string | null;
    tax_invoice_date: string | null;
  };
  const items = (project.project_items as unknown as EmbeddedItem[]) ?? [];
  const costs = (project.project_costs as unknown as EmbeddedCosts | null) ?? null;
  const payments = (project.payments as unknown as EmbeddedPayment[]) ?? [];

  const payment1 = payments.find((p) => p.installment_no === 1);
  const payment2 = payments.find((p) => p.installment_no === 2);
  const payment3 = payments.find((p) => p.installment_no === 3);

  return {
    id: project.id,
    isCancelled: project.is_cancelled,
    initialData: {
      projectDate: project.project_date,
      jobNo: project.job_no,
      // @ts-expect-error -- Supabase types the joined relation loosely here
      customerName: project.customers?.name ?? "",
      projectName: project.project_name,
      salesRepId: project.sales_rep_id,
      customerType: project.customer_type,
      productionStatus: project.production_status ?? "",
      items: (items ?? []).map((it) => ({ category: it.product_category, amount: String(it.amount) })),
      costs: {
        material_cost: costs?.material_cost != null ? String(costs.material_cost) : "",
        glue_cost: costs?.glue_cost != null ? String(costs.glue_cost) : "",
        cutting_cost: costs?.cutting_cost != null ? String(costs.cutting_cost) : "",
        install_cost: costs?.install_cost != null ? String(costs.install_cost) : "",
        parking_cost: costs?.parking_cost != null ? String(costs.parking_cost) : "",
        shipping_cost: costs?.shipping_cost != null ? String(costs.shipping_cost) : "",
      },
      status: payment1?.status ?? payment2?.status ?? payment3?.status ?? (project.payment_status as string | null) ?? "",
      billingNoteNo1: payment1?.billing_note_no ?? "",
      billingNoteDate1: payment1?.billing_note_date ?? "",
      invoiceNo1: payment1?.invoice_no ?? "",
      amount1: payment1?.amount != null ? String(payment1.amount) : "",
      paidDate1: payment1?.paid_date ?? "",
      taxInvoiceNo1: payment1?.tax_invoice_no ?? "",
      taxInvoiceDate1: payment1?.tax_invoice_date ?? "",
      receiptNo1: payment1?.receipt_no ?? "",
      receivedDate1: payment1?.received_date ?? "",
      whtAmount1: payment1?.wht_amount ? String(payment1.wht_amount) : "",
      billingNoteNo2: payment2?.billing_note_no ?? "",
      billingNoteDate2: payment2?.billing_note_date ?? "",
      invoiceNo2: payment2?.invoice_no ?? "",
      amount2: payment2?.amount != null ? String(payment2.amount) : "",
      paidDate2: payment2?.paid_date ?? "",
      taxInvoiceNo2: payment2?.tax_invoice_no ?? "",
      taxInvoiceDate2: payment2?.tax_invoice_date ?? "",
      receiptNo2: payment2?.receipt_no ?? "",
      receivedDate2: payment2?.received_date ?? "",
      whtAmount2: payment2?.wht_amount ? String(payment2.wht_amount) : "",
      billingNoteNo3: payment3?.billing_note_no ?? "",
      billingNoteDate3: payment3?.billing_note_date ?? "",
      invoiceNo3: payment3?.invoice_no ?? "",
      amount3: payment3?.amount != null ? String(payment3.amount) : "",
      paidDate3: payment3?.paid_date ?? "",
      taxInvoiceNo3: payment3?.tax_invoice_no ?? "",
      taxInvoiceDate3: payment3?.tax_invoice_date ?? "",
      receiptNo3: payment3?.receipt_no ?? "",
      receivedDate3: payment3?.received_date ?? "",
      whtAmount3: payment3?.wht_amount ? String(payment3.wht_amount) : "",
    },
  };
}

// Powers the ใบลงผลิต list/detail pages' "บันทึก Project ก่อน" gate — a
// quotation gets its job_number the moment it's accepted (see
// updateQuotationStatus), long before anyone necessarily records the real
// WALLPOD Project Sales entry for it, so job_number alone can't say whether
// that's happened yet. One lightweight query of every recorded job_no
// instead of a per-row existence check, since the list page needs this for
// every accepted quotation at once.
export async function getExistingProjectJobNos(): Promise<Set<string>> {
  if (!isSupabaseConfigured()) return new Set();
  const supabase = await createClient();
  const { data, error } = await supabase.from("projects").select("job_no").not("job_no", "is", null);
  if (error) throw error;
  return new Set((data ?? []).map((row) => row.job_no as string));
}

export interface AdjacentJobNos {
  prevJobNo: string | null;
  nextJobNo: string | null;
}

// Powers the "ย้อนกลับ/หน้าถัดไป" buttons on the edit page — lets someone
// walk through jobs one after another (e.g. filling in cost data) without
// returning to the list and searching each time. Ordered by job_no since
// that's also the order jobs read in visually within the report table's
// per-month groups (JB2601001, 002, 003, ...).
export async function getAdjacentJobNos(jobNo: string): Promise<AdjacentJobNos> {
  if (!isSupabaseConfigured()) return { prevJobNo: null, nextJobNo: null };

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("projects")
    .select("job_no")
    .not("job_no", "is", null)
    .order("job_no", { ascending: true });
  if (error) throw error;

  const jobNos = (data ?? []).map((r) => r.job_no as string);
  const index = jobNos.indexOf(jobNo);
  if (index === -1) return { prevJobNo: null, nextJobNo: null };

  return {
    prevJobNo: index > 0 ? jobNos[index - 1] : null,
    nextJobNo: index < jobNos.length - 1 ? jobNos[index + 1] : null,
  };
}
