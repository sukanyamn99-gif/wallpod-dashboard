import { createClient, isSupabaseConfigured } from "@/lib/supabase/server";
import { yearRange } from "@/lib/work-year";
import { getQuotationItemsByIds, getQuotationItemsByJobNumbers } from "@/lib/data/quotations";
import {
  allocateBillingDocumentSummaryByLine,
  computeBillingDocumentSummary,
  usesExactTotal,
  usesSplitRounds,
} from "@/lib/billing-document-summary";
import { unclaimedSourceLines } from "@/lib/unclaimed-source-lines";
import type {
  BillableBillingNoteItem,
  BillableTaxInvoice,
  BillingDocument,
  BillingDocumentDetail,
  BillingDocumentType,
  PaymentMethod,
  QuotationItemDetail,
  UnbilledInvoice,
} from "@/lib/types";

// Payment installments already invoiced (invoice_no set) and not yet fully
// received — the real-world "please pay these open invoices" set, shared
// by all 3 billing document types (issuing a receipt is what marks them
// received, so they're still eligible right up until that point).
export async function getUnbilledInvoicesForCustomer(customerId: string): Promise<UnbilledInvoice[]> {
  if (!isSupabaseConfigured()) return [];
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("payments")
    .select("id, invoice_no, paid_date, amount, projects!inner(job_no, project_name, customer_id)")
    .eq("projects.customer_id", customerId)
    .not("invoice_no", "is", null)
    .is("received_date", null)
    .order("paid_date", { ascending: true });
  if (error) throw error;

  return (data ?? []).map((row) => {
    // @ts-expect-error -- Supabase types the joined relation loosely here
    const project = row.projects as { job_no: string | null; project_name: string } | null;
    return {
      paymentId: row.id,
      jobNo: project?.job_no ?? null,
      projectName: project?.project_name ?? "",
      invoiceNo: row.invoice_no as string,
      invoiceDate: row.paid_date,
      amount: Number(row.amount),
    };
  });
}

// The mirror image of getUnbilledInvoicesForCustomer — installments already
// received, offered as the "which invoice was this deposit received
// against" picker on a later installment's own document, so staff don't
// have to retype an invoice number and amount they already recorded once.
// Two source shapes, both real in this data: (1) a WALLPOD Project Sales
// payment row with its own invoice_no + received_date (the older, imported
// pattern), and (2) a tax_invoice/invoice document issued straight from a
// quotation with no `payments` row behind it at all (e.g. a manually-typed
// "รับเงินมัดจำ..." line) — relying on (1) alone silently hid every deposit
// of the second kind, which turned out to be the more common case for new
// documents. (2)'s own net payable is computed the same way the print view
// computes it, not read from a raw item sum, so a document with its own
// discount/WHT/retention still offers the correct final amount. Most recent
// first, since the deposit being referenced is usually the latest one.
export async function getReceivedInvoicesForCustomer(
  customerId: string,
  excludeDocId?: string,
  // The type of document being made. A deposit already deducted on another
  // document of THIS type is not offered again — the same deposit is still
  // offered on every other type, since one deposit is normally deducted all the
  // way along the invoice → billing note → tax invoice → receipt chain.
  forDocType?: BillingDocumentType,
): Promise<UnbilledInvoice[]> {
  if (!isSupabaseConfigured()) return [];
  const supabase = await createClient();
  const { data: payments, error } = await supabase
    .from("payments")
    .select("id, invoice_no, paid_date, amount, projects!inner(job_no, project_name, customer_id)")
    .eq("projects.customer_id", customerId)
    .not("invoice_no", "is", null)
    .not("received_date", "is", null)
    .order("paid_date", { ascending: false });
  if (error) throw error;

  const fromPayments: UnbilledInvoice[] = (payments ?? []).map((row) => {
    // @ts-expect-error -- Supabase types the joined relation loosely here
    const project = row.projects as { job_no: string | null; project_name: string } | null;
    return {
      paymentId: row.id,
      jobNo: project?.job_no ?? null,
      projectName: project?.project_name ?? "",
      invoiceNo: row.invoice_no as string,
      invoiceDate: row.paid_date,
      amount: Number(row.amount),
    };
  });

  let docsQuery = supabase
    .from("billing_notes")
    .select(
      "id, doc_no, doc_date, job_no, discount_amount, wht_percent, retention_percent, deposit_deduction_amount, deposit_wht_amount, rounding_amount, created_at, billing_note_items(amount, apply_wht, manual_description, quotations(total))",
    )
    .eq("customer_id", customerId)
    .in("doc_type", ["tax_invoice", "invoice"]);
  if (excludeDocId) docsQuery = docsQuery.neq("id", excludeDocId);
  const { data: docs, error: docsErr } = await docsQuery;
  if (docsErr) throw docsErr;

  // Only a deposit/installment is something to deduct later — a ใบกำกับภาษี
  // that bills a whole quotation in full isn't. A document counts when a line
  // is typed as มัดจำ/งวด, or bills only part of its quotation.
  const isDepositDoc = (doc: { billing_note_items?: unknown }) =>
    ((doc.billing_note_items ?? []) as unknown as {
      amount: number;
      manual_description: string | null;
      quotations: { total: number } | { total: number }[] | null;
    }[]).some((it) => {
      if (it.manual_description && /มัดจำ|งวด/.test(it.manual_description)) return true;
      const quotation = Array.isArray(it.quotations) ? it.quotations[0] : it.quotations;
      return !!quotation && Number(it.amount) < Number(quotation.total) - 0.005;
    });

  const fromDocs: UnbilledInvoice[] = (docs ?? [])
    .filter((doc) => (doc.billing_note_items ?? []).length > 0 && isDepositDoc(doc))
    .map((doc) => {
      const items = (doc.billing_note_items ?? []) as unknown as { amount: number; apply_wht: boolean }[];
      // Recursive by construction: if THIS document is itself a later
      // installment of an earlier deposit, its own deposit_wht_amount
      // already nets that out, so whtAmountThisRound is always "WHT
      // actually withheld by this specific document" (not the whole job's
      // WHT), safe to chain across 3+ installments.
      const summary = computeBillingDocumentSummary(
        items.map((it) => ({ amount: Number(it.amount), applyWht: it.apply_wht })),
        Number(doc.discount_amount),
        Number(doc.wht_percent),
        Number(doc.retention_percent),
        Number(doc.deposit_deduction_amount),
        Number(doc.deposit_wht_amount),
        Number(doc.rounding_amount),
        usesSplitRounds(doc.created_at, "invoice"),
        usesExactTotal(doc.created_at),
      );
      return {
        paymentId: `doc:${doc.id}`,
        jobNo: doc.job_no,
        projectName: "",
        invoiceNo: doc.doc_no,
        invoiceDate: doc.doc_date,
        amount: summary.netPayable,
        whtAmount: summary.whtAmountThisRound,
      };
    });

  // A payment-table row's own invoiceNo can collide with a billing_notes
  // doc_no referencing the same real-world document (both sides of the
  // same deposit) — keep the payments-sourced one, since it carries the
  // real jobNo/projectName, and drop the duplicate doc-sourced entry.
  const paymentInvoiceNos = new Set(fromPayments.map((r) => r.invoiceNo));
  const combined = [...fromPayments, ...fromDocs.filter((r) => !paymentInvoiceNos.has(r.invoiceNo))];
  // Per explicit feedback: the older "IV..." numbering (this app's own
  // doc-no generator uses "INV...") turned out to be stale duplicate
  // entries of the same real deposit rather than a distinct one — e.g. a
  // payments row re-numbered at some point, leaving its old "IV..." value
  // still on file. Only the current "INV..." reference is worth offering.
  let alreadyDeducted = new Set<string>();
  if (forDocType) {
    let deductedQuery = supabase
      .from("billing_notes")
      .select("deposit_deduction_invoice_no")
      .eq("customer_id", customerId)
      .eq("doc_type", forDocType)
      .not("deposit_deduction_invoice_no", "is", null);
    if (excludeDocId) deductedQuery = deductedQuery.neq("id", excludeDocId);
    const { data: deducted, error: deductedErr } = await deductedQuery;
    if (deductedErr) throw deductedErr;
    // The field is free text — "INV…001, INV…002" — so match each INV… number in it.
    alreadyDeducted = new Set(
      (deducted ?? []).flatMap((row) => String(row.deposit_deduction_invoice_no ?? "").match(/INV[\d-]*\d/g) ?? []),
    );
  }
  return combined
    .filter((r) => r.invoiceNo.startsWith("INV") && !alreadyDeducted.has(r.invoiceNo))
    .sort((a, b) => (b.invoiceDate ?? "").localeCompare(a.invoiceDate ?? ""));
}

// ใบกำกับภาษี documents for a customer, quotation-sourced (payment-sourced
// ones already have a real WALLPOD invoice on file and go through
// getUnbilledInvoicesForCustomer instead), excluding any whose quotation is
// already referenced by an existing document of the SAME target type —
// e.g. already billed (ใบวางบิล), so not offered again when creating
// another ใบวางบิล. Originally built just for ใบวางบิล (per the user's
// explicit "ไม่ต้องผ่านใบเสนอราคา" request — staff browse issued tax
// invoices, not the quotations behind them) and now shared by ใบเสร็จรับเงิน
// too, which needs the same source but checked against prior receipts
// instead — a tax invoice already billed via ใบวางบิล is still perfectly
// receiptable, so reusing the billing_note-only check for receipts would
// have wrongly hidden the normal invoice → billing note → receipt flow.
//
// ใบเสร็จรับเงิน additionally browses issued ใบวางบิล documents directly (per
// the user's "ดึงข้อมูลจากใบวางบิลมาให้หน่อย" request) — a quotation-sourced
// line billed via ใบวางบิล has no tax_invoice-type document at all, so
// without this it would be stuck with no way to be receipted except typing
// it in again as a manual line. ใบวางบิล isn't offered as a source for
// ANOTHER ใบวางบิล, only for receipts.
//
// Both also browse issued ใบแจ้งหนี้ (doc_type "invoice") — a job billed
// straight from a quotation before any tax invoice existed yet often only
// has this document type on file (see getBillableBillingNoteItemsForCustomer
// for the same gap on manually-typed lines) — without it, a quotation-sourced
// invoice line had no way to be billed further at all.
export async function getBillableTaxInvoicesForCustomer(
  customerId: string,
  targetDocType: "billing_note" | "receipt" | "tax_invoice",
  // When editing an existing document, exclude its own items from the
  // "already claimed" check — otherwise the document being edited would
  // hide the very tax invoice it was created from.
  excludeDocId?: string,
): Promise<BillableTaxInvoice[]> {
  if (!isSupabaseConfigured()) return [];
  const supabase = await createClient();

  // ใบวางบิล is deliberately never a source here for billing_note/receipt
  // targets — per feedback, ใบเสร็จรับเงิน's "ใบกำกับภาษี/ใบวางบิลที่ยังไม่ได้
  // ออกใบเสร็จ" picker should only ever surface ใบกำกับภาษี items, not a
  // previously-issued ใบวางบิล's own quotation-sourced line. ใบแจ้งหนี้ is
  // also excluded for receipts specifically (a receipt should only ever
  // collect against a real ใบกำกับภาษี), but still a valid source for a new
  // ใบวางบิล, which can be billed straight off an unconverted ใบแจ้งหนี้.
  // ใบกำกับภาษี is the one target where ใบวางบิล IS the source — per the
  // user's explicit "ใบกำกับภาษี ดึงรายการจากใบวางบิลไม่ได้" report: this
  // company issues ใบวางบิล first (from unbilled invoices, an unconverted
  // ใบแจ้งหนี้, or typed lines) and only issues ใบกำกับภาษี once payment is
  // actually in hand, the reverse order from every other target here.
  const sourceDocTypes =
    targetDocType === "receipt"
      ? ["tax_invoice"]
      : targetDocType === "tax_invoice"
        ? ["billing_note"]
        : // ใบวางบิล collects on ใบแจ้งหนี้ only; the ใบกำกับภาษี comes after it.
          ["invoice"];
  const { data: invoices, error } = await supabase
    .from("billing_notes")
    .select(
      "id, doc_no, doc_date, doc_type, discount_amount, wht_percent, retention_percent, billing_note_items(quotation_id, amount, apply_wht, quotations(job_number, total))",
    )
    .in("doc_type", sourceDocTypes)
    .eq("customer_id", customerId);
  if (error) throw error;

  let claimedQuery = supabase
    .from("billing_note_items")
    .select("quotation_id, amount, billing_note_id, billing_notes!inner(doc_type, doc_date)")
    .eq("billing_notes.doc_type", targetDocType)
    .not("quotation_id", "is", null);
  if (excludeDocId) claimedQuery = claimedQuery.neq("billing_note_id", excludeDocId);
  const { data: claimed, error: claimedErr } = await claimedQuery;
  if (claimedErr) throw claimedErr;
  const claims = (claimed ?? []).map((row) => ({
    quotationId: row.quotation_id as string,
    amount: Number(row.amount),
    docDate: (row.billing_notes as unknown as { doc_date: string }).doc_date,
  }));

  const result: BillableTaxInvoice[] = [];
  for (const inv of invoices ?? []) {
    const items = (inv.billing_note_items ?? []) as unknown as {
      quotation_id: string | null;
      amount: number;
      apply_wht: boolean;
      quotations: { job_number: string | null; total: number | null } | null;
    }[];
    if (items.length === 0) continue;

    // A source document can bundle several quotations (e.g. one invoice
    // billing 2 accepted quotations together) — each one is its own
    // separately billable row here, not just the first found.
    // Amounts are allocated proportionally across ALL of the invoice's own
    // lines so a row for one quotation reflects only its own fair share of
    // the invoice's discount/VAT/WHT/retention, not the whole invoice's
    // combined total (see allocateBillingDocumentSummaryByLine).
    const allocated = allocateBillingDocumentSummaryByLine(
      items.map((it) => ({ amount: Number(it.amount), applyWht: it.apply_wht })),
      Number(inv.discount_amount),
      Number(inv.wht_percent),
      Number(inv.retention_percent),
    );
    items.forEach((it, i) => {
      if (!it.quotation_id) return;
      result.push({
        id: `${inv.id}:${it.quotation_id}`,
        sourceDocId: inv.id,
        docNo: inv.doc_no,
        docDate: inv.doc_date,
        quotationId: it.quotation_id,
        jobNo: it.quotations?.job_number ?? null,
        netPayable: allocated[i].netPayable,
        grossAmount: allocated[i].grossAmount,
        quotationTotal: it.quotations?.total != null ? Number(it.quotations.total) : null,
        whtPercent: Number(inv.wht_percent),
        docType: inv.doc_type as "tax_invoice" | "invoice",
      });
    });
  }
  return unclaimedSourceLines(result, claims);
}

// Manually-typed line items for a customer (no quotation_id/payment_id at
// all — e.g. a deposit typed straight into the document before any formal
// quotation/invoice existed for it), offered as a source for ใบวางบิล/
// ใบเสร็จรับเงิน. A quotation-sourced line already surfaces through
// getBillableTaxInvoicesForCustomer once its parent document is scanned
// there too; a payment-sourced line already surfaces through
// getUnbilledInvoicesForCustomer regardless of billing-note status — this
// fills the one remaining gap, since a manual line has no id to browse by
// through either of those. Same source-doc-type rule as
// getBillableTaxInvoicesForCustomer (ใบวางบิล browses ใบกำกับภาษี and
// ใบแจ้งหนี้; ใบเสร็จรับเงิน browses all three, since it can also close out
// an issued ใบวางบิล directly). Excludes lines already copied onto an
// existing document of the target type (billing_note_items.source_item_id),
// so the same line isn't offered twice.
export async function getBillableBillingNoteItemsForCustomer(
  customerId: string,
  targetDocType: "billing_note" | "receipt" | "tax_invoice",
  excludeDocId?: string,
): Promise<BillableBillingNoteItem[]> {
  if (!isSupabaseConfigured()) return [];
  const supabase = await createClient();

  // Same source-doc-type rule as getBillableTaxInvoicesForCustomer — see
  // its comment for why ใบกำกับภาษี is the one target sourced from ใบวางบิล.
  const sourceDocTypes =
    targetDocType === "receipt"
      ? ["tax_invoice"]
      : targetDocType === "tax_invoice"
        ? ["billing_note"]
        : // ใบวางบิล collects on ใบแจ้งหนี้ only; the ใบกำกับภาษี comes after it.
          ["invoice"];
  const { data: notes, error } = await supabase
    .from("billing_notes")
    .select(
      "id, doc_no, doc_date, job_no, billing_note_items(id, quotation_id, payment_id, manual_description, manual_qty, manual_unit, manual_unit_price, amount, apply_wht)",
    )
    .in("doc_type", sourceDocTypes)
    .eq("customer_id", customerId);
  if (error) throw error;

  let claimedQuery = supabase
    .from("billing_note_items")
    .select("billing_note_id, source_item_id, billing_notes!inner(doc_type)")
    .eq("billing_notes.doc_type", targetDocType)
    .not("source_item_id", "is", null);
  if (excludeDocId) claimedQuery = claimedQuery.neq("billing_note_id", excludeDocId);
  const { data: claimed, error: claimedErr } = await claimedQuery;
  if (claimedErr) throw claimedErr;
  const claimedItemIds = new Set((claimed ?? []).map((row) => row.source_item_id as string));

  // A receipt for a typed line (e.g. a deposit) is often typed in by hand rather
  // than copied from the tax invoice, so it carries no source_item_id back to
  // it. For ใบเสร็จรับเงิน, a typed line that already appears on one of this
  // customer's receipts (same text, same amount) counts as receipted too. Each
  // receipt line cancels out one matching candidate, so two identical deposits
  // are not both hidden by a single receipt.
  const lineKey = (description: string, amount: number) =>
    `${description.replace(/\s+/g, " ").trim()}|${Number(amount).toFixed(2)}`;
  const receiptedLineCounts = new Map<string, number>();
  if (targetDocType === "receipt") {
    let receiptsQuery = supabase
      .from("billing_notes")
      .select("id, billing_note_items(manual_description, amount)")
      .eq("doc_type", "receipt")
      .eq("customer_id", customerId);
    if (excludeDocId) receiptsQuery = receiptsQuery.neq("id", excludeDocId);
    const { data: receipts, error: receiptsErr } = await receiptsQuery;
    if (receiptsErr) throw receiptsErr;
    for (const receipt of receipts ?? []) {
      for (const line of (receipt.billing_note_items ?? []) as unknown as { manual_description: string | null; amount: number }[]) {
        if (!line.manual_description) continue;
        const key = lineKey(line.manual_description, line.amount);
        receiptedLineCounts.set(key, (receiptedLineCounts.get(key) ?? 0) + 1);
      }
    }
  }

  const result: BillableBillingNoteItem[] = [];
  for (const note of notes ?? []) {
    const items = (note.billing_note_items ?? []) as unknown as {
      id: string;
      quotation_id: string | null;
      payment_id: string | null;
      manual_description: string | null;
      manual_qty: number | null;
      manual_unit: string | null;
      manual_unit_price: number | null;
      amount: number;
      apply_wht: boolean;
    }[];
    for (const it of items) {
      if (it.quotation_id || it.payment_id || claimedItemIds.has(it.id)) continue;
      if (targetDocType === "receipt" && it.manual_description) {
        const key = lineKey(it.manual_description, it.amount);
        const remaining = receiptedLineCounts.get(key) ?? 0;
        if (remaining > 0) {
          receiptedLineCounts.set(key, remaining - 1);
          continue;
        }
      }
      result.push({
        id: it.id,
        billingNoteDocNo: note.doc_no,
        billingNoteDate: note.doc_date,
        description: it.manual_description ?? "",
        qty: Number(it.manual_qty) || 1,
        unit: it.manual_unit ?? "หน่วย",
        unitPrice: Number(it.manual_unit_price) || 0,
        amount: Number(it.amount),
        applyWht: it.apply_wht,
        jobNo: note.job_no,
      });
    }
  }
  return result;
}

// A quotation-sourced line being bundled into a ใบวางบิล/ใบเสร็จรับเงิน
// should be billed at the ใบกำกับภาษี's own net-payable amount (after that
// tax invoice's own discount/WHT/retention) once one exists for that
// quotation — not the quotation's raw gross total, which would ignore a
// withholding tax the tax invoice already accounted for and overstate what's
// actually owed. Batched (one query covering every quotation-sourced item on
// the document) rather than per-item. Also scans ใบวางบิล documents (not
// just ใบกำกับภาษี) — a receipt can now reference an issued ใบวางบิล
// directly (see getBillableTaxInvoicesForCustomer), and its net payable
// needs the same treatment so the receipt bills the right amount rather
// than falling back to the quotation's raw total.
export async function getNetPayableForQuotationIds(
  supabase: Awaited<ReturnType<typeof createClient>>,
  quotationIds: string[],
): Promise<Record<string, { netPayable: number; grossAmount: number }>> {
  if (quotationIds.length === 0) return {};
  // Only ใบกำกับภาษี/ใบแจ้งหนี้ ever bill a quotation directly (billsQuotationDirectly
  // in actions.ts) — a ใบวางบิล/ใบเสร็จรับเงิน always just copies an already-net
  // amount from one of those, never originates one. Including "billing_note"
  // here was a real bug: creating a NEW ใบวางบิล that references a quotation
  // makes IT the most recent row referencing that quotation, so this would
  // then compute "gross"/"net" from the ใบวางบิล's own (already-net, WHT-less)
  // amount instead of the real originating invoice — silently zeroing out
  // the WHT that invoice actually applied for every ใบวางบิล created after it.
  //
  // First pass just finds which source documents reference any of these
  // quotations, most-recent first. Filtering the embedded billing_note_items
  // here also restricts which of THOSE rows come back (PostgREST filters the
  // embed, not just the parent) — fine for locating candidate documents, but
  // wrong for the proration below, which needs every line on the invoice,
  // not only the ones matching this particular quotationIds query (an
  // invoice can bundle a quotation nobody asked about here too).
  const { data: matches, error: matchErr } = await supabase
    .from("billing_notes")
    .select("id, billing_note_items!inner(quotation_id)")
    .in("doc_type", ["tax_invoice", "invoice"])
    .in("billing_note_items.quotation_id", quotationIds)
    .order("created_at", { ascending: false });
  if (matchErr) throw matchErr;
  const orderedDocIds = [...new Set((matches ?? []).map((row) => row.id as string))];
  if (orderedDocIds.length === 0) return {};

  const { data, error } = await supabase
    .from("billing_notes")
    .select("id, discount_amount, wht_percent, retention_percent, billing_note_items(quotation_id, amount, apply_wht)")
    .in("id", orderedDocIds);
  if (error) throw error;
  const invoiceById = new Map((data ?? []).map((inv) => [inv.id as string, inv]));

  const result: Record<string, { netPayable: number; grossAmount: number }> = {};
  // Walk in most-recent-first order (from the first pass) so "keep the most
  // recent only" below still holds once a quotation is found.
  for (const docId of orderedDocIds) {
    const inv = invoiceById.get(docId);
    if (!inv) continue;
    const items = (inv.billing_note_items ?? []) as unknown as {
      quotation_id: string | null;
      amount: number;
      apply_wht: boolean;
    }[];
    if (items.length === 0) continue;

    // A source document can bundle several quotations — allocate its own
    // discount/VAT/WHT/retention proportionally across ALL of its lines so
    // each queried quotation gets only its own fair share, not the whole
    // document's combined total (see allocateBillingDocumentSummaryByLine).
    const allocated = allocateBillingDocumentSummaryByLine(
      items.map((it) => ({ amount: Number(it.amount), applyWht: it.apply_wht })),
      Number(inv.discount_amount),
      Number(inv.wht_percent),
      Number(inv.retention_percent),
    );
    items.forEach((it, i) => {
      if (!it.quotation_id || !quotationIds.includes(it.quotation_id)) return;
      if (result[it.quotation_id] !== undefined) return; // keep the most recent only
      // grossAmount = this line's own share of the tax invoice's total
      // before its WHT/retention deduction — kept alongside netPayable so a
      // later ใบวางบิล/ใบเสร็จรับเงิน can bill at (and collect toward) the
      // net-payable amount while still printing the invoice's real face
      // value in its "ยอดรวมตามเอกสาร" column.
      result[it.quotation_id] = { netPayable: allocated[i].netPayable, grossAmount: allocated[i].grossAmount };
    });
  }
  return result;
}

// A ใบวางบิล line sourced straight from a quotation (no formal invoice
// recorded yet) should reference the ใบกำกับภาษี for that same quotation
// once one exists, not the quotation itself — the tax invoice is the real
// document being collected on. Batched (one query for every quotation-
// sourced item on the document) rather than per-item.
async function getTaxInvoiceRefsForQuotationIds(
  supabase: Awaited<ReturnType<typeof createClient>>,
  quotationIds: string[],
  // Which formal document a line cites when a quotation has both: a ใบวางบิล
  // collects on the ใบแจ้งหนี้ (the chain runs ใบแจ้งหนี้ → ใบวางบิล → ใบกำกับภาษี
  // → ใบเสร็จ), a ใบเสร็จรับเงิน on the ใบกำกับภาษี. The other kind is the
  // fallback when only that one exists.
  prefer: "invoice" | "tax_invoice" = "tax_invoice",
): Promise<Record<string, { docNo: string; docDate: string }>> {
  if (quotationIds.length === 0) return {};
  const { data, error } = await supabase
    .from("billing_note_items")
    .select("quotation_id, billing_notes!inner(doc_no, doc_date, doc_type, created_at)")
    .in("quotation_id", quotationIds)
    .in("billing_notes.doc_type", ["tax_invoice", "invoice"])
    .order("created_at", { ascending: false, referencedTable: "billing_notes" });
  if (error) throw error;

  type Row = { quotation_id: string | null; billing_notes: { doc_no: string; doc_date: string; doc_type: string } | null };
  const rows = (data ?? []) as unknown as Row[];
  // The preferred kind wins when both exist for the same quotation,
  // regardless of which was issued more recently (a later-dated document of
  // the other kind must never outrank it). Two passes over the same (already
  // most-recent-first) rows: the preferred kind first, then the other only for
  // whichever quotations still have none.
  const order = prefer === "invoice" ? ["invoice", "tax_invoice"] : ["tax_invoice", "invoice"];
  const result: Record<string, { docNo: string; docDate: string }> = {};
  for (const docType of order) {
    for (const row of rows) {
      if (row.quotation_id && row.billing_notes?.doc_type === docType && !result[row.quotation_id]) {
        result[row.quotation_id] = { docNo: row.billing_notes.doc_no, docDate: row.billing_notes.doc_date };
      }
    }
  }
  return result;
}

// Matches a quotation doc no. embedded in free text (e.g. "...ของใบเสนอราคา
// เลขที่ QT6909-013 ..."). Real quotation doc_nos in this app are "QT" +
// digits/dashes, e.g. QT6909-013. Used only as a DISPLAY fallback for a
// hand-typed line with no structured payment_id/quotation_id link — see
// resolveJobNosByQuotationText, which only ever trusts a match once it's
// confirmed against a real row in `quotations`; a string shaped like a
// quotation number that doesn't match anything real just falls through,
// never guessed, same as createBillingDocument's own refusal to
// auto-sync this same kind of line for the financial side (see
// resolvePaymentIdsFromManualItemChain in actions.ts).
const QUOTATION_DOC_NO_PATTERN = /QT[\d-]{5,}/gi;

function extractQuotationDocNos(text: string | null): string[] {
  if (!text) return [];
  return [...text.matchAll(QUOTATION_DOC_NO_PATTERN)].map((m) => m[0]);
}

// One batched lookup for every quotation-shaped string found across a set
// of texts, rather than one query per text — callers extract matches from
// each piece of text themselves (via extractQuotationDocNos) and look them
// up in the returned map.
async function resolveJobNosByQuotationText(
  supabase: Awaited<ReturnType<typeof createClient>>,
  texts: (string | null)[],
): Promise<Record<string, { jobNo: string | null; customerName: string }>> {
  const docNos = new Set<string>();
  for (const text of texts) for (const docNo of extractQuotationDocNos(text)) docNos.add(docNo);
  if (docNos.size === 0) return {};
  const { data } = await supabase.from("quotations").select("doc_no, job_number, customer_name").in("doc_no", [...docNos]);
  return Object.fromEntries(
    (data ?? []).map((q) => [q.doc_no, { jobNo: q.job_number as string | null, customerName: String(q.customer_name ?? "") }]),
  );
}

function sameCustomerName(a: string | null | undefined, b: string | null | undefined): boolean {
  const normalize = (v: string | null | undefined) => (v ?? "").trim().replace(/\s+/g, " ");
  return !!normalize(a) && normalize(a) === normalize(b);
}

// A quotation number found in a line's own text is only trusted when that
// quotation belongs to THIS document's customer — a mistyped number can land
// on a real quotation of a different customer (seen in production: QT6909-016
// typed for QT6910-016), which would otherwise show another customer's JOB.
function jobNoFromQuotationText(
  texts: (string | null)[],
  lookup: Record<string, { jobNo: string | null; customerName: string }>,
  documentCustomerName: string | null | undefined,
): string | null {
  for (const text of texts) {
    for (const docNo of extractQuotationDocNos(text)) {
      const match = lookup[docNo];
      if (match?.jobNo && sameCustomerName(match.customerName, documentCustomerName)) return match.jobNo;
    }
  }
  return null;
}

// A line copied forward from another document (source_item_id) is JOB-less
// itself when the copy was made from a document that carries no job_no — but
// that document's own line was in turn copied from an earlier one, which may
// (e.g. the original ใบแจ้งหนี้ with its JOB picked). Walks the copy chain
// upward, a hop at a time, until some document on it has a job_no. Returns
// startingSourceItemId -> job_no (null when the whole chain has none).
async function resolveJobNosBySourceChain(
  supabase: Awaited<ReturnType<typeof createClient>>,
  sourceItemIds: string[],
): Promise<Record<string, string | null>> {
  const result: Record<string, string | null> = {};
  let originById = new Map(sourceItemIds.map((id) => [id, id]));
  for (const id of sourceItemIds) result[id] = null;

  for (let hop = 0; hop < 6 && originById.size > 0; hop++) {
    const { data, error } = await supabase
      .from("billing_note_items")
      .select("id, source_item_id, billing_notes(job_no)")
      .in("id", [...originById.keys()]);
    if (error) throw error;

    const next = new Map<string, string>();
    for (const row of data ?? []) {
      const origin = originById.get(row.id);
      if (!origin) continue;
      // @ts-expect-error -- Supabase types the joined relation loosely here
      const jobNo = (row.billing_notes as { job_no: string | null } | null)?.job_no ?? null;
      if (jobNo) result[origin] = jobNo;
      else if (row.source_item_id) next.set(row.source_item_id as string, origin);
    }
    originById = next;
  }
  return result;
}

// JOB no. -> project name, for the lists' ชื่อโครงการ column: the job's own
// record (WALLPOD Project Sales) first, and for a job that was never entered
// there, the quotation that carries the same JOB number.
async function resolveProjectNamesByJobNo(
  supabase: Awaited<ReturnType<typeof createClient>>,
  jobNos: string[],
): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  const unique = [...new Set(jobNos.map((j) => j.trim()).filter(Boolean))];
  if (unique.length === 0) return result;

  const { data: projects, error: projectsErr } = await supabase
    .from("projects")
    .select("job_no, project_name")
    .in("job_no", unique);
  if (projectsErr) throw projectsErr;
  for (const p of projects ?? []) {
    if (p.job_no && p.project_name && !result[p.job_no]) result[p.job_no] = p.project_name;
  }

  const missing = unique.filter((j) => !result[j]);
  if (missing.length > 0) {
    const { data: quotations, error: quotationsErr } = await supabase
      .from("quotations")
      .select("job_number, project_name")
      .in("job_number", missing)
      .order("created_at", { ascending: false });
    if (quotationsErr) throw quotationsErr;
    for (const q of quotations ?? []) {
      if (q.job_number && q.project_name && !result[q.job_number]) result[q.job_number] = q.project_name;
    }
  }
  return result;
}

const HEADER_COLUMNS =
  "id, doc_no, doc_type, customer_id, doc_date, credit_days, due_date, sales_rep_id, discount_amount, wht_percent, retention_percent, deposit_deduction_amount, deposit_deduction_invoice_no, deposit_wht_amount, rounding_amount, note, job_no, created_by, created_at, payment_method, bank_name, payment_reference_no, payment_date, customers(name, address, phone, tax_id), sales_reps(name), profiles(full_name)";

type HeaderRow = {
  id: string;
  doc_no: string;
  doc_type: BillingDocumentType;
  customer_id: string;
  doc_date: string;
  credit_days: number;
  due_date: string;
  sales_rep_id: string | null;
  discount_amount: number;
  wht_percent: number;
  retention_percent: number;
  deposit_deduction_amount: number;
  deposit_deduction_invoice_no: string | null;
  deposit_wht_amount: number;
  rounding_amount: number;
  note: string | null;
  job_no: string | null;
  created_by: string | null;
  created_at: string;
  payment_method: PaymentMethod | null;
  bank_name: string | null;
  payment_reference_no: string | null;
  payment_date: string | null;
  customers: { name: string; address: string | null; phone: string | null; tax_id: string | null } | null;
  sales_reps: { name: string } | null;
  // The staff member who issued the document — auto-fills the ผู้วางบิล/
  // ผู้อนุมัติ signature line's name on print, alongside the doc date.
  profiles: { full_name: string } | null;
};

// amount/jobNos aren't derivable from the header row alone (both need
// items) — every caller computes them separately and spreads them in on
// top of this.
function mapHeader(row: HeaderRow): Omit<BillingDocument, "amount" | "jobNos"> {
  return {
    id: row.id,
    docNo: row.doc_no,
    docType: row.doc_type,
    customerId: row.customer_id,
    customerName: row.customers?.name ?? "",
    customerAddress: row.customers?.address ?? null,
    customerTaxId: row.customers?.tax_id ?? null,
    customerPhone: row.customers?.phone ?? null,
    docDate: row.doc_date,
    creditDays: row.credit_days,
    dueDate: row.due_date,
    salesRepId: row.sales_rep_id,
    salesRepName: row.sales_reps?.name ?? null,
    discountAmount: Number(row.discount_amount),
    whtPercent: Number(row.wht_percent),
    retentionPercent: Number(row.retention_percent),
    depositDeductionAmount: Number(row.deposit_deduction_amount),
    depositDeductionInvoiceNo: row.deposit_deduction_invoice_no,
    depositWhtAmount: Number(row.deposit_wht_amount),
    roundingAmount: Number(row.rounding_amount),
    note: row.note,
    jobNo: row.job_no,
    createdById: row.created_by,
    createdByName: row.profiles?.full_name ?? null,
    createdAt: row.created_at,
    paymentMethod: row.payment_method,
    bankName: row.bank_name,
    paymentReferenceNo: row.payment_reference_no,
    paymentDate: row.payment_date,
  };
}

export async function getBillingDocuments(docType: BillingDocumentType, year: number | null = null): Promise<BillingDocument[]> {
  if (!isSupabaseConfigured()) return [];
  const supabase = await createClient();
  // Only the chosen year's documents (by document date); null = every year.
  const range = yearRange(year);
  // Items pulled alongside the header — just enough to compute each row's
  // net payable total and, for the documents created before job_no was
  // stored on the header itself (see getBillingDocumentById's identical
  // fallback), to resolve a JOB number for the list's JOB column.
  const listQuery = supabase
    .from("billing_notes")
    .select(
      `${HEADER_COLUMNS}, billing_note_items(amount, apply_wht, source_item_id, invoice_no_snapshot, manual_description, payments(projects(job_no)), quotations(job_number))`,
    )
    .eq("doc_type", docType);
  const { data, error } = await (range ? listQuery.gte("doc_date", range.from).lt("doc_date", range.to) : listQuery)
    .order("doc_date", { ascending: false })
    .order("doc_no", { ascending: false })
    .order("created_at", { ascending: false });
  if (error) throw error;

  type ListItemRow = {
    amount: number;
    apply_wht: boolean;
    source_item_id: string | null;
    invoice_no_snapshot: string | null;
    manual_description: string | null;
    payments?: { projects: { job_no: string | null } | null } | null;
    quotations?: { job_number: string | null } | null;
  };
  const rows = (data ?? []) as unknown as (HeaderRow & { billing_note_items: ListItemRow[] })[];

  // Lines copied forward from another document resolve their JOB up that
  // copy chain — one batched walk for the whole list.
  const jobNoBySourceItemId = await resolveJobNosBySourceChain(
    supabase,
    [...new Set(rows.flatMap((row) => (row.billing_note_items ?? []).map((it) => it.source_item_id)).filter((v): v is string => !!v))],
  );

  // One batched lookup across every row's items, rather than one query per
  // document — see resolveJobNosByQuotationText.
  const jobNoByQuotationDocNo = await resolveJobNosByQuotationText(
    supabase,
    rows.flatMap((row) => (row.billing_note_items ?? []).flatMap((it) => [it.invoice_no_snapshot, it.manual_description])),
  );

  const documents = rows.map((row) => {
    const items = row.billing_note_items ?? [];
    const summary = computeBillingDocumentSummary(
      items.map((it) => ({ amount: Number(it.amount), applyWht: it.apply_wht })),
      Number(row.discount_amount),
      Number(row.wht_percent),
      Number(row.retention_percent),
      Number(row.deposit_deduction_amount),
      Number(row.deposit_wht_amount),
      Number(row.rounding_amount),
      usesSplitRounds(row.created_at, row.doc_type),
      usesExactTotal(row.created_at),
    );
    // Every DISTINCT job this document actually covers — a ใบวางบิล/
    // ใบเสร็จรับเงิน can legitimately bundle several different JOBs' invoices
    // into one document (see BL202609250001), so the list's JOB column
    // shows all of them instead of just one. Falls back, per item, to the
    // JOB found up its copy chain (resolveJobNosBySourceChain), then to a
    // quotation number extracted from its own text (see
    // resolveJobNosByQuotationText) for a hand-typed line with no
    // structured link at all.
    const jobNoSet = new Set<string>();
    if (row.job_no) jobNoSet.add(row.job_no);
    for (const it of items) {
      const structured = it.payments?.projects?.job_no ?? it.quotations?.job_number;
      if (structured) {
        jobNoSet.add(structured);
        continue;
      }
      const chainJob = it.source_item_id ? jobNoBySourceItemId[it.source_item_id] : null;
      if (chainJob) {
        jobNoSet.add(chainJob);
        continue;
      }
      const textJob = jobNoFromQuotationText(
        [it.invoice_no_snapshot, it.manual_description],
        jobNoByQuotationDocNo,
        row.customers?.name,
      );
      if (textJob) jobNoSet.add(textJob);
    }
    const jobNos = [...jobNoSet];
    return {
      ...mapHeader(row),
      jobNo: jobNos[0] ?? null,
      jobNos,
      amount: summary.netPayable,
      preVat: summary.installmentPreVat ?? summary.afterDiscount,
    };
  });

  // One batched lookup of the project name behind every JOB in the list.
  const projectNameByJobNo = await resolveProjectNamesByJobNo(
    supabase,
    documents.flatMap((doc) => doc.jobNos),
  );
  return documents.map((doc) => ({
    ...doc,
    projectNames: [...new Set(doc.jobNos.map((j) => projectNameByJobNo[j.trim()]).filter((n): n is string => !!n))],
  }));
}

export async function getBillingDocumentById(id: string): Promise<BillingDocumentDetail | null> {
  if (!isSupabaseConfigured()) return null;
  const supabase = await createClient();
  const { data: header, error: headerErr } = await supabase
    .from("billing_notes")
    .select(HEADER_COLUMNS)
    .eq("id", id)
    .maybeSingle();
  if (headerErr) throw headerErr;
  if (!header) return null;

  // For invoices and tax invoices — the two document types that legally
  // need itemized detail — also pull each line's JOB NO. (via its payment's
  // project) so the product/service detail from that job's quotation can be
  // printed underneath — see getQuotationItemsByJobNumbers. quotation_id is
  // always selected (cheap) since it also drives the "ใบเสนอราคา" vs
  // "เลขที่เอกสาร" label on every doc type, not just these two.
  const showsItemizedDetail = header.doc_type === "invoice" || header.doc_type === "tax_invoice";
  const MANUAL_COLUMNS = "manual_description, manual_qty, manual_unit, manual_unit_price";
  // JOB NO. per line is needed for every doc type now — ใบเสร็จรับเงิน
  // items are quotation-sourced (via quotations.job_number) since it bills
  // straight off ใบกำกับภาษี, everything else is payment-sourced (via
  // payments.projects.job_no) — a line can only ever have one of the two.
  const itemsSelect = `id, payment_id, quotation_id, source_item_id, sort_order, invoice_no_snapshot, invoice_date_snapshot, amount, apply_wht, ${MANUAL_COLUMNS}, payments(projects(job_no)), quotations(job_number)`;
  const { data: items, error: itemsErr } = await supabase
    .from("billing_note_items")
    .select(itemsSelect)
    .eq("billing_note_id", id)
    .order("sort_order", { ascending: true });
  if (itemsErr) throw itemsErr;

  type ItemRow = {
    id: string;
    payment_id: string | null;
    quotation_id: string | null;
    source_item_id: string | null;
    sort_order: number;
    invoice_no_snapshot: string;
    invoice_date_snapshot: string | null;
    amount: number;
    apply_wht: boolean;
    manual_description: string | null;
    manual_qty: number | null;
    manual_unit: string | null;
    manual_unit_price: number | null;
    payments?: { projects: { job_no: string | null } | null } | null;
    quotations?: { job_number: string | null } | null;
  };
  const itemRows = (items ?? []) as unknown as ItemRow[];

  // ใบเสร็จรับเงิน can bundle typed lines copied from SEVERAL different
  // ใบกำกับภาษี documents (each covering its own JOB) — a single
  // document-level job_no fallback can't tell those apart, so a copied
  // line's own source is resolved first: walk back to the item it was
  // copied from (billing_note_items.source_item_id, set by
  // toggleBillingNoteItem in billing-document-form.tsx) and read THAT
  // item's parent document's job_no.
  const sourceItemIds = itemRows.map((it) => it.source_item_id).filter((v): v is string => !!v);
  const jobNoBySourceItemId = await resolveJobNosBySourceChain(supabase, [...new Set(sourceItemIds)]);

  let quotationDetailByJobNo: Record<
    string,
    { quotationDocNo: string; items: QuotationItemDetail[]; extraDiscountAmount: number }
  > = {};
  let quotationDetailById: Record<
    string,
    { quotationDocNo: string; items: QuotationItemDetail[]; extraDiscountAmount: number }
  > = {};
  if (showsItemizedDetail) {
    const jobNos = itemRows.filter((it) => !it.quotation_id).map((it) => it.payments?.projects?.job_no ?? null);
    const quotationIds = itemRows.filter((it) => it.quotation_id).map((it) => it.quotation_id as string);
    [quotationDetailByJobNo, quotationDetailById] = await Promise.all([
      getQuotationItemsByJobNumbers(jobNos.filter((j): j is string => !!j)),
      getQuotationItemsByIds(quotationIds),
    ]);
  }

  // ใบวางบิล and ใบเสร็จรับเงิน both bill straight from ใบกำกับภาษี/ใบแจ้งหนี้ now
  // (see getBillableTaxInvoicesForCustomer) — a quotation-sourced line on
  // either should print that formal document's doc no. once one exists, not
  // the quotation's — per explicit feedback, this must also cover ใบแจ้งหนี้
  // (doc_type "invoice"), not just ใบกำกับภาษี, since a quotation is often
  // billed via a plain ใบแจ้งหนี้ before any ใบกำกับภาษี exists for it at all.
  let taxInvoiceRefsByQuotationId: Record<string, { docNo: string; docDate: string }> = {};
  // The line's stored amount is already the tax invoice's net-payable (after
  // its own WHT/retention — see getNetPayableForQuotationIds), so the
  // itemized table's "ยอดรวมตามเอกสาร" column needs this separately to show
  // the invoice's real face value, with the WHT/retention shown as its own
  // explicit deduction column instead of silently baked into a lower total.
  let grossAmountByQuotationId: Record<string, number> = {};
  if (header.doc_type === "billing_note" || header.doc_type === "receipt") {
    const quotationIds = itemRows.filter((it) => it.quotation_id).map((it) => it.quotation_id as string);
    const [refs, netPayable] = await Promise.all([
      getTaxInvoiceRefsForQuotationIds(supabase, quotationIds, header.doc_type === "billing_note" ? "invoice" : "tax_invoice"),
      getNetPayableForQuotationIds(supabase, quotationIds),
    ]);
    taxInvoiceRefsByQuotationId = refs;
    grossAmountByQuotationId = Object.fromEntries(
      Object.entries(netPayable).map(([qid, v]) => [qid, v.grossAmount]),
    );
  }

  // Last-resort DISPLAY-ONLY fallback for a hand-typed line with no
  // structured link at all (no payment_id/quotation_id anywhere in its own
  // copy chain — e.g. a "รับเงินมัดจำ ของใบเสนอราคาเลขที่ QT6909-013 ..." line
  // typed straight into the description, which is what left several real
  // documents permanently unable to show their JOB) — see
  // resolveJobNosByQuotationText.
  const jobNoByQuotationDocNo = await resolveJobNosByQuotationText(
    supabase,
    itemRows.flatMap((it) => [it.invoice_no_snapshot, it.manual_description]),
  );
  const documentCustomerName = (header as unknown as HeaderRow).customers?.name ?? null;
  function jobNoFromText(text: string | null): string | null {
    return jobNoFromQuotationText([text], jobNoByQuotationDocNo, documentCustomerName);
  }

  // Fallback for documents created before job_no was stored on the header
  // itself — derive it from the first item's own payment-sourced JOB (only
  // available when showsItemizedDetail selected payments(projects(job_no))).
  // A quotation-sourced or manual-only document with no stored job_no
  // simply prints blank rather than guessing among a customer's other JOBs.
  const jobNoFallback = header.job_no ?? itemRows.find((it) => it.payments?.projects?.job_no)?.payments?.projects?.job_no ?? null;
  const docSummary = computeBillingDocumentSummary(
    itemRows.map((it) => ({ amount: Number(it.amount), applyWht: it.apply_wht })),
    Number(header.discount_amount),
    Number(header.wht_percent),
    Number(header.retention_percent),
    Number(header.deposit_deduction_amount),
    Number(header.deposit_wht_amount),
    Number(header.rounding_amount),
    usesSplitRounds(header.created_at, header.doc_type),
    usesExactTotal(header.created_at),
  );

  // Falls back, in order: (1) the item's own payment/quotation link;
  // (2) the JOB of the specific ใบกำกับภาษี this line was copied from,
  // when it's a copied typed line (source_item_id — see
  // jobNoBySourceItemId above); (3) a quotation doc no. extracted from
  // THIS line's own text, matched against a real quotations row (see
  // jobNoFromText above) — the last structured signal before giving up
  // on this specific line; then (4) the document's own stored
  // header.job_no for a line with no source of its own (typed fresh,
  // never copied from anywhere, no quotation number in its text
  // either) — not the fuller jobNoFallback above, which also guesses
  // from an unrelated item's own JOB and would misattribute one to a
  // line that has nothing to do with it.
  const lineJobNoOf = (it: ItemRow): string | null =>
    it.payments?.projects?.job_no ??
    it.quotations?.job_number ??
    (it.source_item_id ? jobNoBySourceItemId[it.source_item_id] : null) ??
    jobNoFromText(it.manual_description) ??
    jobNoFromText(it.invoice_no_snapshot) ??
    header.job_no ??
    null;

  // Typed lines (e.g. "มัดจำ 50%") carry no document no. of their own, so the
  // "เลขที่อ้างอิง" on an invoice/tax invoice used to skip them and print
  // nothing. Trace each line to its quotation — directly, or through its
  // JOB — so every ใบแจ้งหนี้/ใบกำกับภาษี can cite the ใบเสนอราคา it came from.
  let quotationRefNos: string[] = [];
  if (showsItemizedDetail) {
    const refJobNos = itemRows.filter((it) => !it.quotation_id).map(lineJobNoOf);
    const refByJobNo = await getQuotationItemsByJobNumbers(refJobNos.filter((j): j is string => !!j));
    const refs = new Set<string>();
    for (const it of itemRows) {
      const docNo = it.quotation_id
        ? quotationDetailById[it.quotation_id]?.quotationDocNo
        : (() => {
            const j = lineJobNoOf(it);
            return j ? refByJobNo[j]?.quotationDocNo : undefined;
          })();
      if (docNo) refs.add(docNo);
    }
    quotationRefNos = [...refs];
  }

  return {
    // @ts-expect-error -- Supabase types the joined relation loosely here
    ...mapHeader(header),
    jobNo: jobNoFallback,
    jobNos: [],
    amount: docSummary.netPayable,
    quotationRefNos,
    items: itemRows.map((it) => {
      const jobNo = lineJobNoOf(it);
      const quotationDetail = it.quotation_id
        ? quotationDetailById[it.quotation_id]
        : jobNo
          ? quotationDetailByJobNo[jobNo]
          : undefined;
      const taxInvoiceRef = it.quotation_id ? taxInvoiceRefsByQuotationId[it.quotation_id] : undefined;
      const amount = Number(it.amount);
      return {
        id: it.id,
        paymentId: it.payment_id,
        quotationId: it.quotation_id,
        invoiceNo: it.invoice_no_snapshot,
        invoiceDate: it.invoice_date_snapshot,
        jobNo,
        amount,
        // Falls back to amount itself for payment-sourced/manual lines,
        // which were never netted against a tax invoice's own WHT.
        grossAmount: (it.quotation_id ? grossAmountByQuotationId[it.quotation_id] : undefined) ?? amount,
        applyWht: it.apply_wht,
        manualDescription: it.manual_description,
        manualQty: it.manual_qty !== null ? Number(it.manual_qty) : null,
        manualUnit: it.manual_unit,
        manualUnitPrice: it.manual_unit_price !== null ? Number(it.manual_unit_price) : null,
        taxInvoiceDocNo: taxInvoiceRef?.docNo ?? null,
        taxInvoiceDocDate: taxInvoiceRef?.docDate ?? null,
        ...(showsItemizedDetail
          ? {
              quotationDocNo: quotationDetail?.quotationDocNo ?? null,
              quotationItems: quotationDetail?.items ?? null,
              quotationExtraDiscountAmount: quotationDetail?.extraDiscountAmount ?? null,
            }
          : {}),
      };
    }),
  };
}

// The ใบเสร็จรับเงิน already issued for each ใบกำกับภาษี, keyed by the tax
// invoice's doc no. Issuing a receipt stamps its number on the installment the
// tax invoice created (payments.tax_invoice_no / receipt_no), which is what
// links the two.
export async function getReceiptsByTaxInvoiceNo(): Promise<Record<string, { id: string; docNo: string }>> {
  if (!isSupabaseConfigured()) return {};
  const supabase = await createClient();
  const { data: payments, error } = await supabase
    .from("payments")
    .select("tax_invoice_no, receipt_no")
    .not("tax_invoice_no", "is", null)
    .not("receipt_no", "is", null);
  if (error) throw error;

  const receiptNos = Array.from(new Set((payments ?? []).map((p) => p.receipt_no as string)));
  const result: Record<string, { id: string; docNo: string }> = {};
  if (receiptNos.length > 0) {
    const { data: receipts, error: receiptErr } = await supabase
      .from("billing_notes")
      .select("id, doc_no, customer_id")
      .eq("doc_type", "receipt")
      .in("doc_no", receiptNos);
    if (receiptErr) throw receiptErr;
    const receiptByNo = new Map(
      (receipts ?? []).map((r) => [r.doc_no as string, { id: r.id as string, docNo: r.doc_no as string, customerId: r.customer_id as string }]),
    );
    // An installment's tax invoice number can be typed by hand in Project Sales
    // for another customer's job and happen to equal a number issued here — the
    // receipt it points at then belongs to someone else, so only trust it when
    // it is for the same customer as the tax invoice.
    const { data: taxInvoices, error: taxErr } = await supabase
      .from("billing_notes")
      .select("doc_no, customer_id")
      .eq("doc_type", "tax_invoice")
      .in("doc_no", Array.from(new Set((payments ?? []).map((p) => p.tax_invoice_no as string))));
    if (taxErr) throw taxErr;
    const customerByTaxInvoiceNo = new Map((taxInvoices ?? []).map((t) => [t.doc_no as string, t.customer_id as string]));
    for (const p of payments ?? []) {
      const receipt = receiptByNo.get(p.receipt_no as string);
      const taxInvoiceNo = p.tax_invoice_no as string;
      if (!receipt || result[taxInvoiceNo]) continue;
      const taxInvoiceCustomerId = customerByTaxInvoiceNo.get(taxInvoiceNo);
      if (taxInvoiceCustomerId && taxInvoiceCustomerId !== receipt.customerId) continue;
      result[taxInvoiceNo] = { id: receipt.id, docNo: receipt.docNo };
    }
  }

  // Not every tax invoice's number reaches a payment installment (e.g. one
  // billed from a job whose installment was entered by hand, or a receipt that
  // bundles several jobs), so fall back to reading the receipts themselves: a
  // receipt follows a tax invoice when it carries a line copied from it or a
  // line for the same quotation at about the same amount.
  const { data: docs, error: docsErr } = await supabase
    .from("billing_notes")
    .select(
      "id, doc_no, doc_type, customer_id, deposit_deduction_amount, deposit_deduction_invoice_no, billing_note_items(id, quotation_id, amount, source_item_id, manual_description)",
    )
    .in("doc_type", ["tax_invoice", "receipt"]);
  if (docsErr) throw docsErr;
  const all = (docs ?? []) as unknown as (ChainDoc & { deposit_deduction_invoice_no: string | null })[];
  const receiptDocs = all.filter((d) => d.doc_type === "receipt");
  // A deposit tax invoice is often settled by a receipt that deducts it as
  // "เงินมัดจำที่ได้รับ" rather than listing it as a line — the receipt then
  // only carries the tax invoice's number as text (e.g. "INV…2, INV…3").
  const depositNosOf = (r: { deposit_deduction_invoice_no: string | null }) =>
    (r.deposit_deduction_invoice_no ?? "")
      .split(",")
      .map((no) => no.trim().toLowerCase())
      .filter(Boolean);
  for (const ti of all.filter((d) => d.doc_type === "tax_invoice")) {
    if (result[ti.doc_no]) continue;
    const found =
      receiptDocs.find((r) => chainFollows(ti, r)) ??
      receiptDocs.find((r) => r.customer_id === ti.customer_id && depositNosOf(r).includes(ti.doc_no.toLowerCase()));
    if (found) result[ti.doc_no] = { id: found.id, docNo: found.doc_no };
  }
  return result;
}

export type DocRef = { id: string; docNo: string };

type ChainDoc = {
  id: string;
  doc_no: string;
  doc_type: string;
  customer_id: string;
  // What the document takes off for a deposit already received (document level).
  deposit_deduction_amount?: number | string | null;
  billing_note_items: {
    id: string;
    quotation_id: string | null;
    amount: number | string;
    source_item_id: string | null;
    manual_description: string | null;
  }[];
};

// Whether `later` carries on from `earlier`: same customer, and a line copied
// from it (source_item_id) or a line for the same quotation at about the same
// amount (within 15%).
function chainFollows(earlier: ChainDoc, later: ChainDoc, quotationDocNos?: Map<string, string>) {
  if (earlier.customer_id !== later.customer_id) return false;
  const earlierItemIds = new Set(earlier.billing_note_items.map((i) => i.id));
  // A typed line (e.g. "รับเงินมัดจำ ของใบเสนอราคาเลขที่ QT… มูลค่า … บาท") has no
  // quotation or source line to follow, but the same text at the same amount on
  // the next document is the same deposit carried forward.
  const lineText = (text: string | null) => (text ?? "").split(" ").filter(Boolean).join(" ");
  // About the same amount (within 15%) — or, for a tax invoice for the balance,
  // which is raised on the full quotation and then takes the deposit off, the
  // amount once that deposit is taken off, since the billing note before it
  // already billed only what was left.
  const deposit = Number(later.deposit_deduction_amount ?? 0);
  const amountClose = (earlierAmount: number | string, laterAmount: number | string) => {
    const base = Number(earlierAmount) || 1;
    if (Math.abs(Number(laterAmount) / base - 1) <= 0.15) return true;
    return deposit > 0 && Math.abs((Number(laterAmount) - deposit) / base - 1) <= 0.15;
  };
  return later.billing_note_items.some(
    (b) =>
      (b.source_item_id && earlierItemIds.has(b.source_item_id)) ||
      (b.quotation_id &&
        earlier.billing_note_items.some((a) => {
          if (a.quotation_id === b.quotation_id) return amountClose(a.amount, b.amount);
          // The earlier line may be typed ("… ของใบเสนอราคาเลขที่ QT…") with the
          // quotation named only in its text.
          const quotationDocNo = quotationDocNos?.get(b.quotation_id as string);
          return (
            !a.quotation_id &&
            !!quotationDocNo &&
            lineText(a.manual_description).includes(quotationDocNo) &&
            amountClose(a.amount, b.amount)
          );
        })) ||
      (!b.quotation_id &&
        lineText(b.manual_description) !== "" &&
        earlier.billing_note_items.some(
          (a) =>
            !a.quotation_id &&
            lineText(a.manual_description) === lineText(b.manual_description) &&
            Math.abs(Number(a.amount) - Number(b.amount)) < 0.01,
        )),
  );
}


// How far each document has got along ใบลงผลิต → ใบแจ้งหนี้ → ใบวางบิล →
// ใบกำกับภาษี. A later document counts as following an earlier one for the same
// customer when it carries a line copied from it (source_item_id), or a line for
// the same quotation at about the same amount — within 15%, so a line that went
// down by its WHT or retention still matches but the other round of a
// 50% / 50% split does not. A deposit invoice is typed by hand with no quotation
// link, so it is found by the quotation number written in its description.
export async function getBillingChainLinks(): Promise<{
  invoiceToBillingNote: Record<string, DocRef>;
  billingNoteToTaxInvoice: Record<string, DocRef>;
  quotationToInvoice: Record<string, DocRef>;
}> {
  const empty = { invoiceToBillingNote: {}, billingNoteToTaxInvoice: {}, quotationToInvoice: {} };
  if (!isSupabaseConfigured()) return empty;
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("billing_notes")
    .select(
      "id, doc_no, doc_type, customer_id, deposit_deduction_amount, billing_note_items(id, quotation_id, amount, source_item_id, manual_description)",
    )
    .in("doc_type", ["invoice", "billing_note", "tax_invoice"]);
  if (error) throw error;

  const docs = (data ?? []) as unknown as ChainDoc[];
  const ofType = (t: string) => docs.filter((d) => d.doc_type === t);

  const { data: quotations, error: quotationErr } = await supabase.from("quotations").select("id, doc_no");
  if (quotationErr) throw quotationErr;
  const quotationDocNos = new Map((quotations ?? []).map((q) => [q.id as string, q.doc_no as string]));

  function linkAll(from: string, to: string): Record<string, DocRef> {
    const later = ofType(to);
    const result: Record<string, DocRef> = {};
    for (const a of ofType(from)) {
      const found = later.find((b) => chainFollows(a, b, quotationDocNos));
      if (found) result[a.id] = { id: found.id, docNo: found.doc_no };
    }
    return result;
  }

  const invoices = ofType("invoice");
  const quotationToInvoice: Record<string, DocRef> = {};
  for (const q of quotations ?? []) {
    const found = invoices.find((d) =>
      d.billing_note_items.some((i) => i.quotation_id === q.id || (i.manual_description ?? "").includes(q.doc_no)),
    );
    if (found) quotationToInvoice[q.id as string] = { id: found.id, docNo: found.doc_no };
  }

  return {
    invoiceToBillingNote: linkAll("invoice", "billing_note"),
    billingNoteToTaxInvoice: linkAll("billing_note", "tax_invoice"),
    quotationToInvoice,
  };
}
