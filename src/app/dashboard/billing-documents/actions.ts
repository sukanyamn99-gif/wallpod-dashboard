"use server";

import { revalidatePath } from "next/cache";
import { createClient, isSupabaseConfigured } from "@/lib/supabase/server";
import { logActivity } from "@/lib/activity-log";
import {
  getBillableBillingNoteItemsForCustomer,
  getBillableTaxInvoicesForCustomer,
  getBillingDocumentById,
  getNetPayableForQuotationIds,
  getReceivedInvoicesForCustomer,
  getUnbilledInvoicesForCustomer,
} from "@/lib/data/billing-documents";
import { getBillableQuotationsForCustomer, normalizeJobNo } from "@/lib/data/quotations";
import { computeBillingDocumentSummary, round2, usesExactTotal } from "@/lib/billing-document-summary";
import { BILLING_DOCUMENT_LABELS, BILLING_DOCUMENT_LIST_PATH } from "@/lib/types";
import type {
  BillableBillingNoteItem,
  BillableQuotation,
  BillableTaxInvoice,
  BillingDocumentType,
  PaymentMethod,
  UnbilledInvoice,
} from "@/lib/types";

// The amount a quotation-sourced line is stored with. A ใบเสร็จรับเงิน that
// withholds tax on a line taken from a tax invoice stores the invoice's amount
// BEFORE its own WHT (the receipt takes WHT off itself, once); everything else
// keeps the amount worked out by the caller. Not exported: a "use server" file
// may only export async functions.
function receiptLineAmount(
  docType: BillingDocumentType,
  billsQuotationDirectly: boolean,
  applyWht: boolean,
  whtPercent: number,
  source: { netPayable: number; grossAmount: number } | undefined,
  fallback: number,
): number {
  if (docType === "receipt" && !billsQuotationDirectly && applyWht && whtPercent > 0 && source) {
    return source.grossAmount;
  }
  return fallback;
}

// Thin server-action wrapper so the create form (client component) can
// re-fetch a customer's open invoices the moment one is picked, without a
// full page reload.
export async function fetchUnbilledInvoices(customerId: string): Promise<UnbilledInvoice[]> {
  if (!customerId) return [];
  return getUnbilledInvoicesForCustomer(customerId);
}

// Powers the "เลือกใบแจ้งหนี้มัดจำ" picker — a customer's own already-received
// installments, offered so the deposit-deduction amount/invoice number can be
// auto-filled instead of retyped.
export async function fetchReceivedInvoices(
  customerId: string,
  excludeDocId?: string,
  forDocType?: BillingDocumentType,
): Promise<UnbilledInvoice[]> {
  if (!customerId) return [];
  return getReceivedInvoicesForCustomer(customerId, excludeDocId, forDocType);
}

// Same idea, for the alternative "bill straight from an accepted quotation"
// path used when a job hasn't been invoiced in WALLPOD Project Sales yet.
// Matched by name, not id — see getBillableQuotationsForCustomer. `jobNo` is
// the JOB picked on the form (its quotation is offered even if already
// recorded as a job), `keepIds` the quotations an edited document already bills.
export async function fetchBillableQuotations(
  customerName: string,
  jobNo?: string | null,
  keepIds?: string[],
): Promise<BillableQuotation[]> {
  if (!customerName) return [];
  return getBillableQuotationsForCustomer(customerName, { jobNo, keepIds });
}

// ใบวางบิล and ใบเสร็จรับเงิน: browse issued tax invoices directly instead
// of the quotations behind them, per the user's explicit request — each
// checked against its own prior documents (a tax invoice already billed is
// still receiptable, and vice versa).
export async function fetchBillableTaxInvoices(
  customerId: string,
  targetDocType: "billing_note" | "receipt" | "tax_invoice",
  excludeDocId?: string,
): Promise<BillableTaxInvoice[]> {
  if (!customerId) return [];
  return getBillableTaxInvoicesForCustomer(customerId, targetDocType, excludeDocId);
}

// ใบวางบิล/ใบเสร็จรับเงิน — issued documents' manually-typed lines with no
// quotation/payment to browse by otherwise (see
// getBillableBillingNoteItemsForCustomer).
export async function fetchBillableBillingNoteItems(
  customerId: string,
  targetDocType: "billing_note" | "receipt" | "tax_invoice",
  excludeDocId?: string,
): Promise<BillableBillingNoteItem[]> {
  if (!customerId) return [];
  return getBillableBillingNoteItemsForCustomer(customerId, targetDocType, excludeDocId);
}

const DOC_PREFIX: Record<BillingDocumentType, string> = {
  invoice: "IV",
  billing_note: "BL",
  tax_invoice: "INV",
  // Deliberately reuses the "RE" prefix payments.receipt_no values already
  // use elsewhere in this app (e.g. RE202608280003).
  receipt: "RE",
};

const LIST_PATH = BILLING_DOCUMENT_LIST_PATH;

function num(v: FormDataEntryValue | null): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function str(v: FormDataEntryValue | null): string | null {
  const s = String(v ?? "").trim();
  return s === "" ? null : s;
}

async function generateBillingDocNo(
  supabase: Awaited<ReturnType<typeof createClient>>,
  docType: BillingDocumentType,
): Promise<string> {
  const now = new Date();
  const yyyymmdd =
    String(now.getFullYear()) + String(now.getMonth() + 1).padStart(2, "0") + String(now.getDate()).padStart(2, "0");
  const prefix = `${DOC_PREFIX[docType]}${yyyymmdd}`;

  // Based on the highest existing sequence number for today, not a plain
  // row count — a deleted document (e.g. a test row cleaned up earlier)
  // leaves a gap, and count+1 would then collide with a still-surviving
  // higher-numbered row every time, since nothing about that count changes
  // between retries. Same fix already applied to Finished Goods' SKU
  // generator for the same reason.
  const { data, error } = await supabase.from("billing_notes").select("doc_no").like("doc_no", `${prefix}%`);
  if (error) throw error;

  let max = 0;
  for (const row of data ?? []) {
    const n = parseInt(row.doc_no.slice(prefix.length), 10);
    if (Number.isFinite(n)) max = Math.max(max, n);
  }
  // Numbers typed by hand into a WALLPOD Project Sales installment never become
  // a billing_notes row, so they must count too — otherwise the next number
  // generated here can repeat one already given to another customer.
  const paymentNoColumn: Record<BillingDocumentType, string> = {
    invoice: "invoice_no",
    billing_note: "billing_note_no",
    tax_invoice: "tax_invoice_no",
    receipt: "receipt_no",
  };
  const column = paymentNoColumn[docType];
  const { data: typedNos } = await supabase.from("payments").select(column).like(column, `${prefix}%`);
  for (const row of (typedNos ?? []) as unknown as Record<string, string | null>[]) {
    const n = parseInt((row[column] ?? "").slice(prefix.length), 10);
    if (Number.isFinite(n)) max = Math.max(max, n);
  }
  const seq = String(max + 1).padStart(4, "0");
  return `${prefix}${seq}`;
}

// generateBillingDocNo's "count existing rows, use count+1" isn't atomic —
// two submissions close together can both read the same count and both
// try to insert the same doc_no. The unique constraint on doc_no is what
// actually prevents the duplicate; this retries with a freshly recomputed
// number instead of surfacing the raw Postgres "duplicate key" error to
// the user, since a re-read a moment later resolves the race on its own.
const DOC_NO_MAX_ATTEMPTS = 5;

async function insertBillingNoteHeader(
  supabase: Awaited<ReturnType<typeof createClient>>,
  docType: BillingDocumentType,
  fields: {
    customerId: string;
    docDate: string;
    creditDays: number;
    dueDate: string;
    salesRepId: string | null;
    discountAmount: number;
    whtPercent: number;
    retentionPercent: number;
    depositDeductionAmount: number;
    depositDeductionInvoiceNo: string | null;
    depositWhtAmount: number;
    roundingAmount: number;
    note: string | null;
    jobNo: string | null;
    paymentMethod: PaymentMethod | null;
    bankName: string | null;
    paymentReferenceNo: string | null;
    paymentDate: string | null;
    createdBy: string | null;
  },
): Promise<{ ok: true; docNo: string; id: string } | { ok: false; error: string }> {
  for (let attempt = 0; attempt < DOC_NO_MAX_ATTEMPTS; attempt++) {
    const docNo = await generateBillingDocNo(supabase, docType);
    const { data, error } = await supabase
      .from("billing_notes")
      .insert({
        doc_no: docNo,
        customer_id: fields.customerId,
        doc_date: fields.docDate,
        credit_days: fields.creditDays,
        due_date: fields.dueDate,
        sales_rep_id: fields.salesRepId,
        doc_type: docType,
        discount_amount: fields.discountAmount,
        wht_percent: fields.whtPercent,
        retention_percent: fields.retentionPercent,
        deposit_deduction_amount: fields.depositDeductionAmount,
        deposit_deduction_invoice_no: fields.depositDeductionInvoiceNo,
        deposit_wht_amount: fields.depositWhtAmount,
        rounding_amount: fields.roundingAmount,
        note: fields.note,
        job_no: fields.jobNo,
        payment_method: fields.paymentMethod,
        bank_name: fields.bankName,
        payment_reference_no: fields.paymentReferenceNo,
        payment_date: fields.paymentDate,
        created_by: fields.createdBy,
      })
      .select("id")
      .single();
    if (!error) return { ok: true, docNo, id: data.id as string };
    if (error.code !== "23505") return { ok: false, error: error.message };
  }
  return { ok: false, error: "ไม่สามารถออกเลขที่เอกสารได้ กรุณาลองใหม่อีกครั้ง" };
}

// Beyond the list page itself, a document that syncs doc numbers onto
// Koonway Project Sales needs the specific edit route for each affected JOB
// revalidated too — the edit form's payments come from a server-fetched
// snapshot, so without this a page already open (or opened right after)
// can show stale data until some other navigation happens to revalidate it.
function revalidateBillingDocumentConsumers(docType: BillingDocumentType, affectedJobNos: string[] = []) {
  revalidatePath(LIST_PATH[docType]);
  revalidatePath("/dashboard/project-sales");
  for (const jobNo of new Set(affectedJobNos)) {
    revalidatePath(`/dashboard/project-sales/edit/${encodeURIComponent(jobNo)}`);
  }
}

// A document that deducts a deposit only asks for the balance this round — the
// deposit itself was already received on an earlier installment. Take the
// deposit (and the WHT already withheld on it) off the installment this
// document creates, shared across its quotation lines in proportion to their
// amounts, so the installments of a JOB add up to the quotation instead of
// counting the deposit twice (once on installment 1, again inside installment 2
// — which also overstated the bank balance on the day the balance came in).
function deductDepositFromInstallments(
  installments: Record<string, number>,
  whtAmounts: Record<string, number>,
  depositAmount: number,
  depositWhtAmount: number,
) {
  const ids = Object.keys(installments);
  if (ids.length === 0 || !(depositAmount > 0)) return;
  const base = ids.reduce((sum, id) => sum + installments[id], 0);
  if (!(base > 0)) return;
  let amountLeft = depositAmount;
  let whtLeft = depositWhtAmount;
  ids.forEach((id, index) => {
    const isLast = index === ids.length - 1;
    const share = installments[id] / base;
    const amountShare = isLast ? amountLeft : Math.round(depositAmount * share * 100) / 100;
    const whtShare = isLast ? whtLeft : Math.round(depositWhtAmount * share * 100) / 100;
    amountLeft = Math.round((amountLeft - amountShare) * 100) / 100;
    whtLeft = Math.round((whtLeft - whtShare) * 100) / 100;
    installments[id] = Math.max(0, Math.round((installments[id] - amountShare) * 100) / 100);
    whtAmounts[id] = Math.max(0, Math.round(((whtAmounts[id] ?? 0) - whtShare) * 100) / 100);
  });
}

const SYNC_FIELDS: Record<BillingDocumentType, { no: string; date: string } | null> = {
  invoice: null,
  billing_note: { no: "billing_note_no", date: "billing_note_date" },
  tax_invoice: { no: "tax_invoice_no", date: "tax_invoice_date" },
  receipt: { no: "receipt_no", date: "received_date" },
};

// A JOB billed straight from an accepted quotation (no WALLPOD Project
// Sales payment installment recorded yet — e.g. a job billed the moment it
// closes, before anyone has entered it into Project Sales) has nowhere for
// the new doc number to land. Per the user's explicit choice ("สร้างงวดการ
// ชำระใหม่ให้อัตโนมัติ"), auto-create the next available installment slot
// (1-3, matching the form's 3 fixed slots) on the matching project and
// write the doc number straight onto it — but only the FIRST time.
//
// Correlated by BOTH payments.source_tax_invoice_id AND
// source_quotation_id. source_tax_invoice_id is the SPECIFIC tax invoice
// that "owns" an installment, not just its quotation. For a tax_invoice/
// invoice document billing directly from a quotation, that's the document's
// own id (it creates/owns whichever installment it lands on, and finds that
// SAME one again on a later edit). For a ใบวางบิล/ใบเสร็จรับเงิน — which
// never bill a quotation directly, only a specific already-issued tax
// invoice (see billing-document-form.tsx) — it's that referenced tax
// invoice's id, passed through as ownerTaxInvoiceId per quotation entry.
// This is what lets a quotation be billed via multiple PARTIAL tax invoices
// (each getting its own installment) without one later document colliding
// with another's slot — matching on quotation id alone couldn't tell two
// partial tax invoices for the same quotation apart. source_quotation_id is
// ALSO required in the match because the reverse can happen too — a single
// source tax invoice can bundle several quotations (see
// getBillableTaxInvoicesForCustomer), so matching on source_tax_invoice_id
// alone couldn't tell those apart if two of them land on the same project.
// Best-effort throughout — a job with no matching project yet, or with all
// 3 slots already used and no existing match, is skipped silently rather
// than failing the whole document.
async function syncQuotationSourcedInstallments(
  supabase: Awaited<ReturnType<typeof createClient>>,
  docType: BillingDocumentType,
  docNo: string,
  docDate: string,
  liveQuotations: { id: string; job_number: string | null; total: number }[],
  netPayableByQuotationId: Record<string, { netPayable: number; grossAmount: number }>,
  ownerTaxInvoiceIdByQuotationId: Record<string, string>,
  installmentAmountByQuotationId: Record<string, number> = {},
  whtAmountByQuotationId: Record<string, number> = {},
  // A ใบวางบิล/ใบเสร็จรับเงิน only points at an installment its tax invoice
  // already created (and sized, deposit included) — it must not overwrite that
  // amount with the tax invoice's undeducted figure.
  keepExistingAmounts = false,
): Promise<string[]> {
  const syncFields = SYNC_FIELDS[docType];
  const withJobNo = liveQuotations.filter(
    (q): q is { id: string; job_number: string; total: number } => !!q.job_number,
  );
  if (!syncFields || withJobNo.length === 0) return [];

  const { data: projects, error: projErr } = await supabase.from("projects").select("id, job_no").not("job_no", "is", null);
  if (projErr) return [];
  const projectByJobNo = new Map<string, { id: string; job_no: string }>();
  for (const p of projects ?? []) {
    if (p.job_no) projectByJobNo.set(normalizeJobNo(p.job_no), { id: p.id, job_no: p.job_no });
  }

  // Money isn't in hand yet for billing_note/tax_invoice (only issuing a
  // receipt means it's been received) — mirrors parseForm's own
  // paidAmount rule in project-sales/actions.ts (receipt_no is what counts
  // an installment as paid, not an invoice/billing-note number alone).
  const received = docType === "receipt";

  const affectedJobNos: string[] = [];
  for (const q of withJobNo) {
    const ownerTaxInvoiceId = ownerTaxInvoiceIdByQuotationId[q.id];
    if (!ownerTaxInvoiceId) continue; // shouldn't happen — every caller supplies one

    const project = projectByJobNo.get(normalizeJobNo(q.job_number));
    if (!project) continue;

    const { data: existing, error: existingErr } = await supabase
      .from("payments")
      .select("id, installment_no, source_tax_invoice_id, source_quotation_id, receipt_no, amount, billing_note_no, tax_invoice_no")
      .eq("project_id", project.id);
    if (existingErr) continue;

    const netAmount = installmentAmountByQuotationId[q.id] ?? netPayableByQuotationId[q.id]?.netPayable ?? q.total;
    const whtAmount = whtAmountByQuotationId[q.id] ?? 0;
    // Matched by BOTH source_tax_invoice_id and source_quotation_id — a
    // single source tax invoice can bundle several quotations, so matching
    // on source_tax_invoice_id alone could pick up an installment that
    // actually belongs to a DIFFERENT quotation on that same invoice
    // (possible when two of its quotations land on the same project/job).
    let priorRow = (existing ?? []).find(
      (p) => p.source_tax_invoice_id === ownerTaxInvoiceId && p.source_quotation_id === q.id,
    );
    // A tax invoice is issued straight from the quotation, so it counts itself
    // the owner of a NEW installment — but the ใบวางบิล that came before it
    // already opened one for this same quotation (owned by the ใบแจ้งหนี้ it was
    // made from). Without this the tax invoice and receipt land on a second
    // installment and the first is left holding only the billing note number.
    // So when this document has no installment of its own, take over one that an
    // earlier document opened for the same quotation, hasn't got this document
    // type's number yet and is about the same amount (within 15%, so the other
    // round of a 50% / 50% split is left alone).
    let adopted = false;
    if (!priorRow) {
      const ownNoField = syncFields.no as "billing_note_no" | "tax_invoice_no" | "receipt_no";
      priorRow = (existing ?? [])
        .filter(
          (p) =>
            p.source_quotation_id === q.id &&
            p.source_tax_invoice_id &&
            !p[ownNoField] &&
            Math.abs(Number(p.amount) / (netAmount || 1) - 1) <= 0.15,
        )
        .sort((a, b) => Number(a.installment_no) - Number(b.installment_no))[0];
      adopted = !!priorRow;
    }

    if (priorRow) {
      // Already-received installments keep their status — a later edit to
      // the tax invoice/billing note that produced this installment
      // shouldn't silently un-receive money that already came in.
      const keepAmount = keepExistingAmounts && priorRow.amount !== null && priorRow.amount !== undefined;
      const rowAmount = keepAmount ? Number(priorRow.amount) : netAmount;
      const patch: Record<string, unknown> = {
        ...(keepAmount ? {} : { amount: netAmount, wht_amount: whtAmount }),
        [syncFields.no]: docNo,
        [syncFields.date]: docDate,
        // The tax invoice (and the receipt that follows it) become the
        // installment's owner, so later edits find this same row again. A
        // billing note leaves the owner as it was.
        ...(adopted && docType !== "billing_note" ? { source_tax_invoice_id: ownerTaxInvoiceId } : {}),
      };
      if (received) {
        patch.status = "เก็บเงินเรียบร้อย";
        patch.outstanding_amount = 0;
      } else if (!priorRow.receipt_no) {
        patch.status = "รอชำระเงิน";
        patch.outstanding_amount = rowAmount;
      }
      const { error: updateErr } = await supabase.from("payments").update(patch).eq("id", priorRow.id);
      if (updateErr) continue;
      affectedJobNos.push(project.job_no);
      continue;
    }

    const usedSlots = new Set((existing ?? []).map((p) => p.installment_no));
    const nextSlot = [1, 2, 3].find((n) => !usedSlots.has(n));
    if (!nextSlot) continue;

    const { error: insertErr } = await supabase.from("payments").insert({
      project_id: project.id,
      installment_no: nextSlot,
      amount: netAmount,
      wht_amount: whtAmount,
      status: received ? "เก็บเงินเรียบร้อย" : "รอชำระเงิน",
      outstanding_amount: received ? 0 : netAmount,
      source_quotation_id: q.id,
      source_tax_invoice_id: ownerTaxInvoiceId,
      [syncFields.no]: docNo,
      [syncFields.date]: docDate,
    });
    if (insertErr) continue;
    affectedJobNos.push(project.job_no);
  }
  return affectedJobNos;
}

// Clears this document's own sync fields off whatever installment(s) it
// previously wrote them to, before syncQuotationSourcedInstallments
// re-applies them for whatever's still selected on this edit — simpler and
// more robust than tracking which quotation ids were removed, since it's
// scoped by source_tax_invoice_id (never set on a manually-linked,
// payment-sourced row) rather than by quotation id, which can no longer
// uniquely identify one installment now that a quotation may be split
// across several partial tax invoices.
async function clearQuotationSourcedSyncFields(
  supabase: Awaited<ReturnType<typeof createClient>>,
  docType: BillingDocumentType,
  docNo: string,
): Promise<void> {
  const syncFields = SYNC_FIELDS[docType];
  if (!syncFields) return;
  await supabase
    .from("payments")
    .update({ [syncFields.no]: null, [syncFields.date]: null })
    .eq(syncFields.no, docNo)
    .not("source_tax_invoice_id", "is", null);
}

// A manual item (see ParsedManualItem) can be a straight copy of a line
// that appeared on an earlier billing document — "เครดิตมัดจำ"/"ติ๊กเลือกใบที่
// เคยออกไปแล้ว" style flows chain these forward via source_item_id, possibly
// several documents deep (e.g. a receipt crediting a tax invoice that itself
// credited a billing note). When that chain bottoms out in a line that was
// originally selected by a direct payments.id reference (a real foreign key,
// not inferred from text), this document can sync its doc no./date back onto
// that SAME payments row exactly like a direct itemPaymentIds selection —
// closing the gap that otherwise leaves every document downstream of that
// first one permanently unable to link back to WALLPOD Project Sales.
// A chain that bottoms out in a line with no payment_id (a hand-typed
// "รับเงินมัดจำ..." deposit note written before any payments row existed,
// referencing a quotation only as free text) has no reliable FK to resolve
// — walking stops there and that item is left unsynced, same as before this
// function existed. Returns a map keyed by the manual item's OWN
// sourceItemId (what the caller already has) -> the resolved payments.id.
async function resolvePaymentIdsFromManualItemChain(
  supabase: Awaited<ReturnType<typeof createClient>>,
  manualItems: { sourceItemId: string | null }[],
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  let frontier = manualItems.map((m) => m.sourceItemId).filter((id): id is string => !!id);
  // Tracks, for each id currently being looked up, which of the CALLER's
  // own sourceItemId values it descended from — so a resolution found
  // several hops down still maps back to the right caller-facing key.
  let originById = new Map(frontier.map((id) => [id, id]));

  for (let hop = 0; hop < 6 && frontier.length > 0; hop++) {
    const { data: rows, error } = await supabase
      .from("billing_note_items")
      .select("id, payment_id, source_item_id")
      .in("id", frontier);
    if (error || !rows) break;
    const nextFrontier: string[] = [];
    const nextOriginById = new Map<string, string>();
    for (const row of rows) {
      const origin = originById.get(row.id);
      if (!origin) continue;
      if (row.payment_id) {
        result.set(origin, row.payment_id);
      } else if (row.source_item_id) {
        nextFrontier.push(row.source_item_id);
        nextOriginById.set(row.source_item_id, origin);
      }
      // else: dead end (manual, no further source) — origin stays unresolved.
    }
    frontier = nextFrontier;
    originById = nextOriginById;
  }
  return result;
}

interface ParsedManualItem {
  description: string;
  qty: number;
  unit: string;
  unitPrice: number;
  amount: number;
  applyWht: boolean;
  // Set when this row was copied from an issued ใบวางบิล's own manual line
  // (see BillableBillingNoteItem) — stored so that source line isn't
  // offered again once this receipt actually saves.
  sourceItemId: string | null;
  // The source document's own doc_date, when this row was copied from one
  // — stored as invoice_date_snapshot so the printed "เอกสารวันที่" column
  // isn't blank for a copied line. A plain typed row has no date of its own.
  sourceDate: string | null;
  // The source document's own doc_no, when copied — stored as
  // invoice_no_snapshot (overriding the description there) so "เลขที่เอกสาร"
  // shows the real document number instead of the free-typed text.
  sourceDocNo: string | null;
  // Printed line position — see migration_086. Set from the form's own
  // reorderable preview list (billing-document-form.tsx), not the order
  // this row happens to appear in the manual-items array.
  sortOrder: number;
}

// A third source of line items, alongside existing invoices and
// quotations: typed straight into the document (e.g. a one-off charge
// with nothing tracked elsewhere) — or copied from an issued ใบวางบิล's own
// manual line, which is submitted through these exact same fields (see
// billing-document-form.tsx's toggleBillingNoteItem). Parallel repeated
// fields, one entry per row; rows with an empty description are dropped
// rather than rejected, since the client always submits every row it's
// rendering.
function parseManualItems(formData: FormData): ParsedManualItem[] {
  const descriptions = formData.getAll("item_manual_description").map((v) => String(v));
  const qtys = formData.getAll("item_manual_qty").map((v) => String(v));
  const units = formData.getAll("item_manual_unit").map((v) => String(v));
  const unitPrices = formData.getAll("item_manual_unit_price").map((v) => String(v));
  const grosses = formData.getAll("item_manual_gross").map((v) => String(v));
  const applyWhts = formData.getAll("item_manual_apply_wht").map((v) => String(v));
  const sourceItemIds = formData.getAll("item_manual_source_id").map((v) => String(v));
  const sourceDates = formData.getAll("item_manual_date").map((v) => String(v));
  const sourceDocNos = formData.getAll("item_manual_doc_no").map((v) => String(v));
  const sortOrders = formData.getAll("item_manual_sort_order").map((v) => num(v));

  return descriptions
    .map((description, i) => {
      const qty = num(qtys[i]) || 1;
      const unitPrice = Math.max(0, num(unitPrices[i]));
      const computedAmount = round2(qty * unitPrice * 1.07);
      // A quoted VAT-inclusive total (picked from the quotation) is the amount
      // billed when the price reproduces it to within 2 satang — a 2-decimal
      // price can't always land on it exactly.
      const gross = round2(Math.max(0, num(grosses[i])));
      const amount =
        gross > 0 && Math.abs(gross - Math.abs(computedAmount)) <= 0.02 ? (computedAmount < 0 ? -gross : gross) : computedAmount;
      return {
        description: description.trim(),
        qty,
        unit: str(units[i]) ?? "หน่วย",
        unitPrice,
        // ราคาต่อหน่วย is entered pre-VAT — stored amount is VAT-inclusive,
        // matching every other item source and computeBillingDocumentSummary
        // (mirrors manualItemAmount in billing-document-form.tsx).
        amount,
        applyWht: applyWhts[i] !== "false",
        sourceItemId: sourceItemIds[i] || null,
        sourceDate: sourceDates[i] || null,
        sourceDocNo: sourceDocNos[i] || null,
        sortOrder: sortOrders[i] ?? 0,
      };
    })
    .filter((it) => it.description);
}

interface ParsedBillingDocument {
  customerId: string;
  docDate: string;
  creditDays: number;
  dueDate: string;
  salesRepId: string | null;
  discountAmount: number;
  whtPercent: number;
  retentionPercent: number;
  depositDeductionAmount: number;
  depositDeductionInvoiceNo: string | null;
  depositWhtAmount: number;
  roundingAmount: number;
  note: string | null;
  // Set only in create mode, from whatever JOB the JobNoSelect picker had
  // selected — printed as "เลขที่ Job" on the document. Never present on
  // edit (that form doesn't render the picker), so an edit save leaves
  // whatever was already stored untouched (see updateBillingDocument).
  jobNoRef: string | null;
  // ใบเสร็จรับเงิน-only — always parsed (harmless when absent) since only
  // that document type's form ever submits these fields.
  paymentMethod: PaymentMethod | null;
  bankName: string | null;
  paymentReferenceNo: string | null;
  paymentDate: string | null;
  itemPaymentIds: string[];
  itemPaymentApplyWht: boolean[];
  // Printed line position — see migration_086. Parallel to itemPaymentIds/
  // itemQuotationIds respectively, from the form's reorderable preview list.
  itemPaymentSortOrders: number[];
  itemQuotationIds: string[];
  itemQuotationApplyWht: boolean[];
  itemQuotationSortOrders: number[];
  // ใบกำกับภาษี/ใบแจ้งหนี้ only — a partial-billing override (staff editing
  // the amount down from the quotation's full total), parallel to
  // itemQuotationIds. Empty/non-positive entries mean "no override" (bill
  // the full amount, today's existing behavior).
  itemQuotationAmountOverrides: (number | null)[];
  // ใบวางบิล/ใบเสร็จรับเงิน only — the SPECIFIC tax invoice id each
  // quotation-sourced entry was selected from (parallel to
  // itemQuotationIds), needed once a quotation can be billed via multiple
  // partial tax invoices — quotation id alone can no longer say which
  // installment this document's referenced tax invoice actually owns.
  itemQuotationTaxInvoiceRefIds: (string | null)[];
  manualItems: ParsedManualItem[];
}

const PAYMENT_METHODS: PaymentMethod[] = ["เงินสด", "เช็ค", "โอนเงิน", "บัตรเครดิต"];

// Shared by create and update — both need the exact same fields validated
// and parsed identically.
function parseBillingDocumentForm(formData: FormData): { error: string } | ({ error: null } & ParsedBillingDocument) {
  const customerId = str(formData.get("customer_id"));
  if (!customerId) return { error: "กรุณาเลือกลูกค้า" };

  const docDate = str(formData.get("doc_date")) ?? new Date().toISOString().slice(0, 10);
  const creditDays = Math.max(0, Math.round(num(formData.get("credit_days"))));
  const dueDate = new Date(docDate);
  dueDate.setDate(dueDate.getDate() + creditDays);

  const salesRepId = str(formData.get("sales_rep_id"));
  const discountAmount = Math.max(0, num(formData.get("discount_amount")));
  const whtPercent = Math.max(0, num(formData.get("wht_percent")));
  const retentionPercent = Math.max(0, num(formData.get("retention_percent")));
  const depositDeductionAmount = Math.max(0, num(formData.get("deposit_deduction_amount")));
  const depositDeductionInvoiceNo = str(formData.get("deposit_deduction_invoice_no"));
  const depositWhtAmount = Math.max(0, num(formData.get("deposit_wht_amount")));
  // Satang rounding decided by the form's own summary (withSatangRounding) —
  // bounded to a couple of satang so a tampered value can't move real money.
  const roundingAmount = Math.min(0.02, Math.max(-0.02, num(formData.get("rounding_amount"))));
  const note = str(formData.get("note"));
  const jobNoRef = str(formData.get("job_no_ref"));

  const paymentMethodRaw = str(formData.get("payment_method"));
  const paymentMethod = PAYMENT_METHODS.includes(paymentMethodRaw as PaymentMethod) ? (paymentMethodRaw as PaymentMethod) : null;
  const bankName = str(formData.get("bank_name"));
  const paymentReferenceNo = str(formData.get("payment_reference_no"));
  const paymentDate = str(formData.get("payment_date"));

  const itemPaymentIds = formData.getAll("item_payment_id").map((v) => String(v));
  const itemPaymentApplyWht = formData.getAll("item_payment_apply_wht").map((v) => String(v) !== "false");
  const itemPaymentSortOrders = formData.getAll("item_payment_sort_order").map((v) => num(v));
  const itemQuotationIds = formData.getAll("item_quotation_id").map((v) => String(v));
  const itemQuotationApplyWht = formData.getAll("item_quotation_apply_wht").map((v) => String(v) !== "false");
  const itemQuotationSortOrders = formData.getAll("item_quotation_sort_order").map((v) => num(v));
  const itemQuotationAmountOverrides = formData.getAll("item_quotation_amount").map((v) => {
    const n = num(v);
    return n > 0 ? n : null;
  });
  const itemQuotationTaxInvoiceRefIds = formData.getAll("item_quotation_tax_invoice_ref_id").map((v) => {
    const s = String(v);
    return s === "" ? null : s;
  });
  const manualItems = parseManualItems(formData);
  if (itemPaymentIds.length === 0 && itemQuotationIds.length === 0 && manualItems.length === 0) {
    return { error: "กรุณาเลือกหรือกรอกรายการอย่างน้อย 1 รายการ" };
  }

  return {
    error: null,
    customerId,
    docDate,
    creditDays,
    dueDate: dueDate.toISOString().slice(0, 10),
    salesRepId,
    discountAmount,
    whtPercent,
    retentionPercent,
    depositDeductionAmount,
    depositDeductionInvoiceNo,
    depositWhtAmount,
    roundingAmount,
    note,
    jobNoRef,
    paymentMethod,
    bankName,
    paymentReferenceNo,
    paymentDate,
    itemPaymentIds,
    itemPaymentApplyWht,
    itemPaymentSortOrders,
    itemQuotationIds,
    itemQuotationApplyWht,
    itemQuotationSortOrders,
    itemQuotationAmountOverrides,
    itemQuotationTaxInvoiceRefIds,
    manualItems,
  };
}

export async function createBillingDocument(docType: BillingDocumentType, formData: FormData) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถบันทึกได้ในโหมดทดลอง", id: null };
  }

  const parsed = parseBillingDocumentForm(formData);
  if (parsed.error !== null) return { error: parsed.error, id: null };
  const {
    customerId,
    docDate,
    creditDays,
    dueDate,
    salesRepId,
    discountAmount,
    whtPercent,
    retentionPercent,
    depositDeductionAmount,
    depositDeductionInvoiceNo,
    depositWhtAmount,
    roundingAmount,
    note,
    jobNoRef,
    paymentMethod,
    bankName,
    paymentReferenceNo,
    paymentDate,
    itemPaymentIds,
    itemPaymentApplyWht,
    itemPaymentSortOrders,
    itemQuotationIds,
    itemQuotationApplyWht,
    itemQuotationSortOrders,
    itemQuotationAmountOverrides,
    itemQuotationTaxInvoiceRefIds,
    manualItems,
  } = parsed;
  // Keyed lookups, not positional zipping — Supabase's .in(...) result
  // order isn't guaranteed to match itemPaymentIds/itemQuotationIds, but
  // these maps were built from the exact same parallel arrays the form
  // submitted, so they're correct regardless of DB row order.
  const paymentApplyWhtMap = new Map(itemPaymentIds.map((id, i) => [id, itemPaymentApplyWht[i] ?? true]));
  const paymentSortOrderMap = new Map(itemPaymentIds.map((id, i) => [id, itemPaymentSortOrders[i] ?? 0]));
  const quotationApplyWhtMap = new Map(itemQuotationIds.map((id, i) => [id, itemQuotationApplyWht[i] ?? true]));
  const quotationSortOrderMap = new Map(itemQuotationIds.map((id, i) => [id, itemQuotationSortOrders[i] ?? 0]));
  const quotationAmountOverrideMap = new Map(itemQuotationIds.map((id, i) => [id, itemQuotationAmountOverrides[i]]));
  const quotationTaxInvoiceRefMap = new Map(itemQuotationIds.map((id, i) => [id, itemQuotationTaxInvoiceRefIds[i]]));
  // ใบกำกับภาษี/ใบแจ้งหนี้ bill a quotation directly and own whichever
  // installment they create; ใบวางบิล/ใบเสร็จรับเงิน only ever reference an
  // already-issued tax invoice, so the installment they update is that
  // referenced invoice's own — see syncQuotationSourcedInstallments.
  const billsQuotationDirectly = docType === "tax_invoice" || docType === "invoice";

  // Finished-goods stock deduction — only meaningful for tax_invoice, per
  // the user's explicit "ตัดกับบิลขาย...ตอนออกใบกำกับภาษี...ตัดอัตโนมัติ"
  // requirement. Silently ignored for every other doc type even if somehow
  // present in the submitted form.
  const finishedGoodIds = formData.getAll("item_finished_good_id").map((v) => String(v));
  const finishedGoodQtys = formData.getAll("item_finished_good_qty").map((v) => num(v));

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  // Fresh read of the live rows — never trust client-submitted amounts —
  // used both to snapshot each item and (for payments) to sync fields
  // back after. Quotation-sourced items have no payment to sync back onto
  // yet (the job hasn't been recorded in WALLPOD Project Sales) — staff
  // fill that in manually once it has been.
  const [livePaymentsResult, liveQuotationsResult, netPayableByQuotationId] = await Promise.all([
    itemPaymentIds.length > 0
      ? supabase.from("payments").select("id, invoice_no, paid_date, amount, projects(job_no)").in("id", itemPaymentIds)
      : Promise.resolve({ data: [], error: null }),
    itemQuotationIds.length > 0
      ? supabase.from("quotations").select("id, doc_no, quote_date, total, job_number").in("id", itemQuotationIds)
      : Promise.resolve({ data: [], error: null }),
    getNetPayableForQuotationIds(supabase, itemQuotationIds),
  ]);
  if (livePaymentsResult.error) return { error: livePaymentsResult.error.message, id: null };
  if (liveQuotationsResult.error) return { error: liveQuotationsResult.error.message, id: null };
  const livePayments = livePaymentsResult.data ?? [];
  const liveQuotations = liveQuotationsResult.data ?? [];
  if (livePayments.length !== itemPaymentIds.length) {
    return { error: "ไม่พบรายการใบแจ้งหนี้บางรายการ กรุณาลองใหม่", id: null };
  }
  if (liveQuotations.length !== itemQuotationIds.length) {
    return { error: "ไม่พบรายการใบเสนอราคาบางรายการ กรุณาลองใหม่", id: null };
  }

  const headerResult = await insertBillingNoteHeader(supabase, docType, {
    customerId,
    docDate,
    creditDays,
    dueDate,
    salesRepId,
    discountAmount,
    whtPercent,
    retentionPercent,
    depositDeductionAmount,
    depositDeductionInvoiceNo,
    depositWhtAmount,
    roundingAmount,
    note,
    jobNo: jobNoRef,
    paymentMethod,
    bankName,
    paymentReferenceNo,
    paymentDate,
    createdBy: user?.id ?? null,
  });
  if (!headerResult.ok) return { error: headerResult.error, id: null };
  const { docNo, id: docId } = headerResult;
  const doc = { id: docId };

  // A ใบกำกับภาษี/ใบแจ้งหนี้ billing a quotation directly owns whichever
  // installment it creates (its own doc id is the correlator); a ใบวางบิล/
  // ใบเสร็จรับเงิน updates the installment already owned by the specific tax
  // invoice it selected. Also resolves each quotation-sourced line's real
  // billed amount — a staff-entered partial override when billing directly
  // (billsQuotationDirectly), else the referenced tax invoice's own
  // net-payable (after its own discount/WHT/retention), else the
  // quotation's raw total.
  const ownerTaxInvoiceIdByQuotationId: Record<string, string> = {};
  // What THIS document's own billing_note_items row stores — gross when
  // billing a quotation directly (matches the tax invoice's real face
  // value, per the itemized print view), already-net when referencing an
  // existing tax invoice.
  const quotationBilledAmountById: Record<string, number> = {};
  // What is actually written on the line. Same as the above, except a
  // ใบเสร็จรับเงิน that withholds tax on a line taken from a tax invoice: the
  // invoice's figure is already net of its own WHT, and this receipt takes
  // WHT off the line itself, so the line must carry the pre-WHT amount or the
  // WHT would be deducted twice (and on a smaller base).
  const quotationStoredAmountById: Record<string, number> = {};
  // What actually lands on the Project Sales installment — always the net,
  // cash-equivalent amount (gross minus this line's own WHT/retention),
  // distinct from quotationBilledAmountById when billing a quotation
  // directly (which stores gross).
  const installmentAmountByQuotationId: Record<string, number> = {};
  const whtAmountByQuotationId: Record<string, number> = {};
  for (const q of liveQuotations) {
    const owner = billsQuotationDirectly ? doc.id : quotationTaxInvoiceRefMap.get(q.id);
    if (owner) ownerTaxInvoiceIdByQuotationId[q.id] = owner;
    const override = billsQuotationDirectly ? quotationAmountOverrideMap.get(q.id) : null;
    // billsQuotationDirectly must never consult netPayableByQuotationId — on
    // an EDIT of an already-saved tax_invoice/invoice, that lookup would find
    // THIS SAME document (its own previously-stored, already-net amount) as
    // the "prior" invoice for its own quotation and net it down again, a
    // real bug that compounded the WHT deduction further on every re-save
    // (confirmed against production: a ฿3,852 gross invoice was found stored
    // as ฿3,744 after one edit, then a receipt referencing it deducted WHT a
    // second time on top of that). billsQuotationDirectly always originates
    // the gross figure itself — override or the quotation's own raw total.
    quotationBilledAmountById[q.id] = billsQuotationDirectly
      ? (override ?? q.total)
      : (netPayableByQuotationId[q.id]?.netPayable ?? q.total);
    quotationStoredAmountById[q.id] = receiptLineAmount(
      docType,
      billsQuotationDirectly,
      quotationApplyWhtMap.get(q.id) ?? true,
      whtPercent,
      netPayableByQuotationId[q.id],
      quotationBilledAmountById[q.id],
    );
    // How much of this installment is already settled via a WHT
    // certificate rather than cash — synced onto the installment so
    // Project Sales can tell "still owed" apart from "settled, just not in
    // cash" (see getFullProjectReport/getProjectByJobNo). Billing a
    // quotation directly: this document's own WHT%/retention% applies to
    // its own gross billed amount — computed via the same summary function
    // the print view uses, so the installment nets out exactly like the
    // document itself does. Referencing an existing tax invoice instead:
    // the gap between that invoice's gross and its already-net amount IS
    // its WHT (and retention, if any) — already settled at that invoice's
    // own issuance, not recomputed from this document's (typically 0) WHT%.
    if (billsQuotationDirectly) {
      const applyWht = quotationApplyWhtMap.get(q.id) ?? true;
      const grossAmount = quotationBilledAmountById[q.id];
      const lineSummary = computeBillingDocumentSummary(
        [{ amount: grossAmount, applyWht }],
        0,
        whtPercent,
        retentionPercent,
        0,
        0,
        0,
        false,
        true,
      );
      installmentAmountByQuotationId[q.id] = lineSummary.netPayable;
      whtAmountByQuotationId[q.id] = Math.round((lineSummary.whtAmount + lineSummary.retentionAmount) * 100) / 100;
    } else {
      const gross = netPayableByQuotationId[q.id]?.grossAmount ?? q.total;
      installmentAmountByQuotationId[q.id] = quotationBilledAmountById[q.id];
      whtAmountByQuotationId[q.id] = Math.round((gross - quotationBilledAmountById[q.id]) * 100) / 100;
    }
  }
  if (billsQuotationDirectly) {
    deductDepositFromInstallments(installmentAmountByQuotationId, whtAmountByQuotationId, depositDeductionAmount, depositWhtAmount);
  }

  const { error: itemsErr } = await supabase.from("billing_note_items").insert([
    ...livePayments.map((p) => ({
      billing_note_id: doc.id,
      payment_id: p.id,
      invoice_no_snapshot: p.invoice_no,
      invoice_date_snapshot: p.paid_date,
      amount: p.amount,
      apply_wht: paymentApplyWhtMap.get(p.id) ?? true,
      sort_order: paymentSortOrderMap.get(p.id) ?? 0,
    })),
    ...liveQuotations.map((q) => ({
      billing_note_id: doc.id,
      quotation_id: q.id,
      invoice_no_snapshot: q.doc_no,
      invoice_date_snapshot: q.quote_date,
      amount: quotationStoredAmountById[q.id],
      apply_wht: quotationApplyWhtMap.get(q.id) ?? true,
      sort_order: quotationSortOrderMap.get(q.id) ?? 0,
    })),
    ...manualItems.map((m) => ({
      billing_note_id: doc.id,
      invoice_no_snapshot: m.sourceDocNo ?? m.description,
      invoice_date_snapshot: m.sourceDate,
      amount: m.amount,
      manual_description: m.description,
      manual_qty: m.qty,
      manual_unit: m.unit,
      manual_unit_price: m.unitPrice,
      apply_wht: m.applyWht,
      source_item_id: m.sourceItemId,
      sort_order: m.sortOrder,
    })),
  ]);
  if (itemsErr) return { error: `บันทึกเอกสารสำเร็จ แต่บันทึกรายการไม่สำเร็จ: ${itemsErr.message}`, id: doc.id };

  // Deduct finished-goods stock, automatically, only when issuing a
  // ใบกำกับภาษี — matches the user's explicit requirement that this
  // deduction happen at tax-invoice time with no separate confirmation
  // step. Best-effort per line: a failed deduction is surfaced but doesn't
  // roll back the already-created document, consistent with this app's
  // existing convention for secondary writes after the primary record
  // lands (e.g. image uploads in Sale Report/Stock Product).
  if (docType === "tax_invoice" && finishedGoodIds.length > 0) {
    for (let i = 0; i < finishedGoodIds.length; i++) {
      const qty = finishedGoodQtys[i];
      if (!(qty > 0)) continue;
      const { error: deductErr } = await supabase.rpc("record_finished_goods_movement", {
        p_id: finishedGoodIds[i],
        p_type: "out",
        p_qty: qty,
        p_note: `ตัดสต๊อกตามใบกำกับภาษี ${docNo}`,
        p_reference: docNo,
      });
      if (deductErr) {
        return {
          error: `บันทึกใบกำกับภาษีสำเร็จ (${docNo}) แต่ตัดสต๊อกสินค้าสำเร็จรูปบางรายการไม่สำเร็จ: ${deductErr.message}`,
          id: doc.id,
        };
      }
    }
    revalidatePath("/dashboard/finished-goods");
  }

  // Sync the doc number back onto WALLPOD Project Sales, closing the loop —
  // which field depends on which document type was just issued.
  const syncFields = SYNC_FIELDS[docType];
  const paymentJobNos: string[] = [];
  if (syncFields && itemPaymentIds.length > 0) {
    // Per-row, not a bulk .update().in() — each payment's own WHT
    // deduction (this document's WHT% against its own amount) can differ
    // per line depending on its applyWht flag.
    for (const p of livePayments) {
      const applyWht = paymentApplyWhtMap.get(p.id) ?? true;
      const whtAmount = applyWht ? Math.round(((p.amount / 1.07) * (whtPercent / 100)) * 100) / 100 : 0;
      const { error: syncErr } = await supabase
        .from("payments")
        .update({ [syncFields.no]: docNo, [syncFields.date]: docDate, wht_amount: whtAmount })
        .eq("id", p.id);
      if (syncErr) {
        return { error: `บันทึกเอกสารสำเร็จ แต่อัปเดตเลขที่เอกสารใน Project Sales ไม่สำเร็จ: ${syncErr.message}`, id: doc.id };
      }
      // @ts-expect-error -- Supabase types the joined relation loosely here
      const jobNo = (p.projects as { job_no: string | null } | null)?.job_no;
      if (jobNo) paymentJobNos.push(jobNo);
    }
  }
  // invoice: no field to sync — eligibility already requires invoice_no to
  // already be set on the payment, so this document just formalizes/prints it.

  // Manual items copied forward from an earlier document (see
  // resolvePaymentIdsFromManualItemChain) that chain back to a real
  // payments.id get the exact same sync treatment as a direct itemPaymentIds
  // selection above — just resolved indirectly instead of ticked directly.
  if (syncFields && manualItems.length > 0) {
    const manualLinks = await resolvePaymentIdsFromManualItemChain(supabase, manualItems);
    const applyWhtByPaymentId = new Map<string, boolean>();
    for (const m of manualItems) {
      const paymentId = m.sourceItemId ? manualLinks.get(m.sourceItemId) : undefined;
      if (paymentId && !itemPaymentIds.includes(paymentId)) applyWhtByPaymentId.set(paymentId, m.applyWht);
    }
    if (applyWhtByPaymentId.size > 0) {
      const { data: chainPayments } = await supabase
        .from("payments")
        .select("id, amount, projects(job_no)")
        .in("id", [...applyWhtByPaymentId.keys()]);
      for (const p of chainPayments ?? []) {
        const applyWht = applyWhtByPaymentId.get(p.id) ?? true;
        const whtAmount = applyWht ? Math.round(((p.amount / 1.07) * (whtPercent / 100)) * 100) / 100 : 0;
        const { error: syncErr } = await supabase
          .from("payments")
          .update({ [syncFields.no]: docNo, [syncFields.date]: docDate, wht_amount: whtAmount })
          .eq("id", p.id);
        if (syncErr) continue; // best-effort — this is a secondary, indirectly-resolved link
        // @ts-expect-error -- Supabase types the joined relation loosely here
        const jobNo = (p.projects as { job_no: string | null } | null)?.job_no;
        if (jobNo) paymentJobNos.push(jobNo);
      }
    }
  }

  // Quotation-sourced items (JOB billed directly from an accepted
  // quotation, no payment installment recorded yet) get a brand-new
  // installment auto-created on the matching JOB instead — see
  // syncQuotationSourcedInstallments.
  const quotationJobNos = await syncQuotationSourcedInstallments(
    supabase,
    docType,
    docNo,
    docDate,
    liveQuotations,
    netPayableByQuotationId,
    ownerTaxInvoiceIdByQuotationId,
    installmentAmountByQuotationId,
    whtAmountByQuotationId,
    !billsQuotationDirectly,
  );

  await logActivity(`สร้าง${BILLING_DOCUMENT_LABELS[docType]}`, docNo);
  revalidateBillingDocumentConsumers(docType, [...paymentJobNos, ...quotationJobNos]);
  return { error: null, id: doc.id as string };
}

export async function updateBillingDocument(docType: BillingDocumentType, id: string, formData: FormData) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถบันทึกได้ในโหมดทดลอง" };
  }

  // Fresh read, not client-supplied — this is the true "before" state used
  // to work out which invoices were removed from the bundle below, matching
  // this app's established audit/edit convention (e.g. Goods Receipt's
  // updateGoodsReceipt, Stock Requisition's updateStockRequisition).
  const existing = await getBillingDocumentById(id);
  if (!existing) return { error: "ไม่พบเอกสารนี้ในระบบ" };

  const newDocNo = str(formData.get("doc_no")) ?? existing.docNo;

  const parsed = parseBillingDocumentForm(formData);
  if (parsed.error !== null) return { error: parsed.error };
  const {
    customerId,
    docDate,
    creditDays,
    dueDate,
    salesRepId,
    discountAmount,
    whtPercent,
    retentionPercent,
    depositDeductionAmount,
    depositDeductionInvoiceNo,
    depositWhtAmount,
    roundingAmount,
    note,
    jobNoRef,
    paymentMethod,
    bankName,
    paymentReferenceNo,
    paymentDate,
    itemPaymentIds,
    itemPaymentApplyWht,
    itemPaymentSortOrders,
    itemQuotationIds,
    itemQuotationApplyWht,
    itemQuotationSortOrders,
    itemQuotationAmountOverrides,
    itemQuotationTaxInvoiceRefIds,
    manualItems,
  } = parsed;
  const paymentApplyWhtMap = new Map(itemPaymentIds.map((id, i) => [id, itemPaymentApplyWht[i] ?? true]));
  const paymentSortOrderMap = new Map(itemPaymentIds.map((id, i) => [id, itemPaymentSortOrders[i] ?? 0]));
  const quotationApplyWhtMap = new Map(itemQuotationIds.map((id, i) => [id, itemQuotationApplyWht[i] ?? true]));
  const quotationSortOrderMap = new Map(itemQuotationIds.map((id, i) => [id, itemQuotationSortOrders[i] ?? 0]));
  const quotationAmountOverrideMap = new Map(itemQuotationIds.map((id, i) => [id, itemQuotationAmountOverrides[i]]));
  const quotationTaxInvoiceRefMap = new Map(itemQuotationIds.map((id, i) => [id, itemQuotationTaxInvoiceRefIds[i]]));
  // See createBillingDocument's identical logic.
  const billsQuotationDirectly = docType === "tax_invoice" || docType === "invoice";

  const supabase = await createClient();

  const [livePaymentsResult, liveQuotationsResult, netPayableByQuotationId] = await Promise.all([
    itemPaymentIds.length > 0
      ? supabase.from("payments").select("id, invoice_no, paid_date, amount, projects(job_no)").in("id", itemPaymentIds)
      : Promise.resolve({ data: [], error: null }),
    itemQuotationIds.length > 0
      ? supabase.from("quotations").select("id, doc_no, quote_date, total, job_number").in("id", itemQuotationIds)
      : Promise.resolve({ data: [], error: null }),
    getNetPayableForQuotationIds(supabase, itemQuotationIds),
  ]);
  if (livePaymentsResult.error) return { error: livePaymentsResult.error.message };
  if (liveQuotationsResult.error) return { error: liveQuotationsResult.error.message };
  const livePayments = livePaymentsResult.data ?? [];
  const liveQuotations = liveQuotationsResult.data ?? [];
  if (livePayments.length !== itemPaymentIds.length) {
    return { error: "ไม่พบรายการใบแจ้งหนี้บางรายการ กรุณาลองใหม่" };
  }
  if (liveQuotations.length !== itemQuotationIds.length) {
    return { error: "ไม่พบรายการใบเสนอราคาบางรายการ กรุณาลองใหม่" };
  }

  const { error: updateErr } = await supabase
    .from("billing_notes")
    .update({
      doc_no: newDocNo,
      customer_id: customerId,
      doc_date: docDate,
      credit_days: creditDays,
      due_date: dueDate,
      sales_rep_id: salesRepId,
      discount_amount: discountAmount,
      wht_percent: whtPercent,
      retention_percent: retentionPercent,
      deposit_deduction_amount: depositDeductionAmount,
      deposit_deduction_invoice_no: depositDeductionInvoiceNo,
      deposit_wht_amount: depositWhtAmount,
      rounding_amount: roundingAmount,
      note,
      payment_method: paymentMethod,
      bank_name: bankName,
      payment_reference_no: paymentReferenceNo,
      payment_date: paymentDate,
      // ใบเสร็จรับเงิน is the only type whose edit form renders a job_no
      // field at all (see billing-document-form.tsx) — every other type's
      // edit form never submits job_no_ref, so unconditionally writing
      // jobNoRef here would silently null out whatever job_no those types'
      // create step already set. Scoping this by docType keeps their edit
      // saves byte-for-byte unaffected.
      ...(docType === "receipt" ? { job_no: jobNoRef } : {}),
    })
    .eq("id", id);
  if (updateErr?.code === "23505") return { error: "แก้ไขไม่สำเร็จ — เลขที่เอกสารนี้มีอยู่ในระบบแล้ว กรุณาใช้เลขที่อื่น" };
  if (updateErr) return { error: updateErr.message };

  const { error: deleteItemsErr } = await supabase.from("billing_note_items").delete().eq("billing_note_id", id);
  if (deleteItemsErr) {
    return { error: `แก้ไขข้อมูลทั่วไปสำเร็จ แต่แก้ไขรายการไม่สำเร็จ: ${deleteItemsErr.message}` };
  }

  // See createBillingDocument's identical logic — resolves each
  // quotation-sourced line's owning tax invoice and real billed amount.
  const ownerTaxInvoiceIdByQuotationId: Record<string, string> = {};
  const quotationBilledAmountById: Record<string, number> = {};
  const quotationStoredAmountById: Record<string, number> = {};
  const installmentAmountByQuotationId: Record<string, number> = {};
  const whtAmountByQuotationId: Record<string, number> = {};
  for (const q of liveQuotations) {
    const owner = billsQuotationDirectly ? id : quotationTaxInvoiceRefMap.get(q.id);
    if (owner) ownerTaxInvoiceIdByQuotationId[q.id] = owner;
    const override = billsQuotationDirectly ? quotationAmountOverrideMap.get(q.id) : null;
    // See createBillingDocument's identical guard — billsQuotationDirectly
    // must never consult netPayableByQuotationId, which would otherwise find
    // THIS SAME document as the "prior" invoice for its own quotation on an
    // edit and net it down again.
    quotationBilledAmountById[q.id] = billsQuotationDirectly
      ? (override ?? q.total)
      : (netPayableByQuotationId[q.id]?.netPayable ?? q.total);
    quotationStoredAmountById[q.id] = receiptLineAmount(
      docType,
      billsQuotationDirectly,
      quotationApplyWhtMap.get(q.id) ?? true,
      whtPercent,
      netPayableByQuotationId[q.id],
      quotationBilledAmountById[q.id],
    );
    if (billsQuotationDirectly) {
      const applyWht = quotationApplyWhtMap.get(q.id) ?? true;
      const grossAmount = quotationBilledAmountById[q.id];
      const lineSummary = computeBillingDocumentSummary(
        [{ amount: grossAmount, applyWht }],
        0,
        whtPercent,
        retentionPercent,
        0,
        0,
        0,
        false,
        usesExactTotal(existing.createdAt),
      );
      installmentAmountByQuotationId[q.id] = lineSummary.netPayable;
      whtAmountByQuotationId[q.id] = Math.round((lineSummary.whtAmount + lineSummary.retentionAmount) * 100) / 100;
    } else {
      const gross = netPayableByQuotationId[q.id]?.grossAmount ?? q.total;
      installmentAmountByQuotationId[q.id] = quotationBilledAmountById[q.id];
      whtAmountByQuotationId[q.id] = Math.round((gross - quotationBilledAmountById[q.id]) * 100) / 100;
    }
  }
  if (billsQuotationDirectly) {
    deductDepositFromInstallments(installmentAmountByQuotationId, whtAmountByQuotationId, depositDeductionAmount, depositWhtAmount);
  }

  const { error: itemsErr } = await supabase.from("billing_note_items").insert([
    ...livePayments.map((p) => ({
      billing_note_id: id,
      payment_id: p.id,
      invoice_no_snapshot: p.invoice_no,
      invoice_date_snapshot: p.paid_date,
      amount: p.amount,
      apply_wht: paymentApplyWhtMap.get(p.id) ?? true,
      sort_order: paymentSortOrderMap.get(p.id) ?? 0,
    })),
    ...liveQuotations.map((q) => ({
      billing_note_id: id,
      quotation_id: q.id,
      invoice_no_snapshot: q.doc_no,
      invoice_date_snapshot: q.quote_date,
      amount: quotationStoredAmountById[q.id],
      apply_wht: quotationApplyWhtMap.get(q.id) ?? true,
      sort_order: quotationSortOrderMap.get(q.id) ?? 0,
    })),
    ...manualItems.map((m) => ({
      billing_note_id: id,
      invoice_no_snapshot: m.sourceDocNo ?? m.description,
      invoice_date_snapshot: m.sourceDate,
      amount: m.amount,
      manual_description: m.description,
      manual_qty: m.qty,
      manual_unit: m.unit,
      manual_unit_price: m.unitPrice,
      apply_wht: m.applyWht,
      source_item_id: m.sourceItemId,
      sort_order: m.sortOrder,
    })),
  ]);
  if (itemsErr) return { error: `แก้ไขรายการไม่สำเร็จ: ${itemsErr.message}` };

  // Reconcile the sync-back: clear the field on any invoice that was
  // removed from the bundle (it's no longer represented by this document),
  // then (re)set it on every invoice now selected — same fields
  // createBillingDocument syncs on create, just with an extra "removed"
  // step edit needs and create doesn't.
  const oldPaymentIds = new Set(existing.items.map((it) => it.paymentId).filter((pid): pid is string => !!pid));
  const removedPaymentIds = [...oldPaymentIds].filter((pid) => !itemPaymentIds.includes(pid));

  const syncFields = SYNC_FIELDS[docType];
  const paymentJobNos: string[] = [];
  if (syncFields) {
    if (removedPaymentIds.length > 0) {
      const { error: clearErr } = await supabase
        .from("payments")
        .update({ [syncFields.no]: null, [syncFields.date]: null })
        .in("id", removedPaymentIds);
      if (clearErr) {
        return { error: `แก้ไขเอกสารสำเร็จ แต่ล้างเลขที่เอกสารของรายการที่ถูกเอาออกไม่สำเร็จ: ${clearErr.message}` };
      }
    }
    // Per-row, not a bulk .update().in() — each payment's own WHT
    // deduction can differ per line depending on its applyWht flag.
    for (const p of livePayments) {
      const applyWht = paymentApplyWhtMap.get(p.id) ?? true;
      const whtAmount = applyWht ? Math.round(((p.amount / 1.07) * (whtPercent / 100)) * 100) / 100 : 0;
      const { error: syncErr } = await supabase
        .from("payments")
        .update({ [syncFields.no]: newDocNo, [syncFields.date]: docDate, wht_amount: whtAmount })
        .eq("id", p.id);
      if (syncErr) {
        return { error: `แก้ไขเอกสารสำเร็จ แต่อัปเดตเลขที่เอกสารใน Project Sales ไม่สำเร็จ: ${syncErr.message}` };
      }
      // @ts-expect-error -- Supabase types the joined relation loosely here
      const jobNo = (p.projects as { job_no: string | null } | null)?.job_no;
      if (jobNo) paymentJobNos.push(jobNo);
    }
  }

  // Same manual-item chain resolution as createBillingDocument — see
  // resolvePaymentIdsFromManualItemChain. Re-run on every edit (not just
  // create) so a re-save after the underlying payments row gained the
  // ability to be matched (e.g. the project was recorded later) picks it up.
  if (syncFields && manualItems.length > 0) {
    const manualLinks = await resolvePaymentIdsFromManualItemChain(supabase, manualItems);
    const applyWhtByPaymentId = new Map<string, boolean>();
    for (const m of manualItems) {
      const paymentId = m.sourceItemId ? manualLinks.get(m.sourceItemId) : undefined;
      if (paymentId && !itemPaymentIds.includes(paymentId)) applyWhtByPaymentId.set(paymentId, m.applyWht);
    }
    if (applyWhtByPaymentId.size > 0) {
      const { data: chainPayments } = await supabase
        .from("payments")
        .select("id, amount, projects(job_no)")
        .in("id", [...applyWhtByPaymentId.keys()]);
      for (const p of chainPayments ?? []) {
        const applyWht = applyWhtByPaymentId.get(p.id) ?? true;
        const whtAmount = applyWht ? Math.round(((p.amount / 1.07) * (whtPercent / 100)) * 100) / 100 : 0;
        const { error: syncErr } = await supabase
          .from("payments")
          .update({ [syncFields.no]: newDocNo, [syncFields.date]: docDate, wht_amount: whtAmount })
          .eq("id", p.id);
        if (syncErr) continue; // best-effort — this is a secondary, indirectly-resolved link
        // @ts-expect-error -- Supabase types the joined relation loosely here
        const jobNo = (p.projects as { job_no: string | null } | null)?.job_no;
        if (jobNo) paymentJobNos.push(jobNo);
      }
    }
  }

  // Same reconciliation, for quotation-sourced items — previously only done
  // on create, which is exactly why editing a document never propagated
  // changes back to WALLPOD Project Sales at all for this source. Clear
  // first (scoped to whatever this document itself previously synced),
  // then resync so only the still-selected lines get their fields set
  // again — see clearQuotationSourcedSyncFields.
  // Clear scoped to the OLD doc_no (whatever was previously synced under
  // it), then resync using the NEW one — so a renamed doc_no propagates to
  // every installment it's already linked to, not just future syncs.
  await clearQuotationSourcedSyncFields(supabase, docType, existing.docNo);
  const quotationJobNos = await syncQuotationSourcedInstallments(
    supabase,
    docType,
    newDocNo,
    docDate,
    liveQuotations,
    netPayableByQuotationId,
    ownerTaxInvoiceIdByQuotationId,
    installmentAmountByQuotationId,
    whtAmountByQuotationId,
    !billsQuotationDirectly,
  );

  await logActivity(
    `แก้ไข${BILLING_DOCUMENT_LABELS[docType]}`,
    newDocNo !== existing.docNo ? `${newDocNo} (เปลี่ยนจาก ${existing.docNo})` : newDocNo,
  );
  const routeSegment = docType.replace("_", "-");
  revalidateBillingDocumentConsumers(docType, [...paymentJobNos, ...quotationJobNos]);
  revalidatePath(`/dashboard/billing-documents/${routeSegment}/edit/${id}`);
  revalidatePath(`/dashboard/billing-documents/${routeSegment}/view/${id}`);
  return { error: null };
}

export async function deleteBillingDocument(docType: BillingDocumentType, id: string) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถลบได้ในโหมดทดลอง" };
  }

  const supabase = await createClient();
  const { data: doc } = await supabase.from("billing_notes").select("doc_no").eq("id", id).single();
  const { error } = await supabase.from("billing_notes").delete().eq("id", id);
  if (error) return { error: error.message };

  // A deleted ใบวางบิล/ใบกำกับภาษี/ใบเสร็จรับเงิน shouldn't keep showing its
  // doc no./date on a WALLPOD Project Sales installment as if it still
  // existed — clear whichever pair this doc type syncs (matched by doc_no,
  // since that's the stable link regardless of whether the item was
  // payment-sourced or a quotation-sourced auto-created installment). Only
  // the two synced columns are cleared — the installment's amount/status
  // and any other doc number on it are left untouched.
  const syncFields = SYNC_FIELDS[docType];
  let affectedJobNos: string[] = [];
  if (syncFields && doc?.doc_no) {
    const { data: affectedPayments } = await supabase
      .from("payments")
      .select("id, projects(job_no)")
      .eq(syncFields.no, doc.doc_no);
    if (affectedPayments && affectedPayments.length > 0) {
      affectedJobNos = affectedPayments
        // @ts-expect-error -- Supabase types the joined relation loosely here
        .map((p) => (p.projects as { job_no: string | null } | null)?.job_no)
        .filter((j): j is string => !!j);
      await supabase.from("payments").update({ [syncFields.no]: null, [syncFields.date]: null }).eq(syncFields.no, doc.doc_no);
    }
  }

  await logActivity(`ลบ${BILLING_DOCUMENT_LABELS[docType]}`, doc?.doc_no ?? null);
  revalidateBillingDocumentConsumers(docType, affectedJobNos);
  return { error: null };
}
