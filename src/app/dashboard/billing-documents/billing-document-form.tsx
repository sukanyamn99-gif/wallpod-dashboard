"use client";

import { useActionState, useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { ArrowDown, ArrowUp, Package, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NumberInput } from "@/components/ui/number-input";
import { DateInput } from "@/components/ui/date-input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { CustomerAutocomplete } from "@/components/dashboard/customer-autocomplete";
import { JobNoSelect } from "@/components/dashboard/job-no-select";
import { formatTHB } from "@/lib/format";
import { computeBillingDocumentSummary, round2, usesExactTotal, usesSplitRounds, withSatangRounding } from "@/lib/billing-document-summary";
import {
  createBillingDocument,
  fetchBillableBillingNoteItems,
  fetchBillableQuotations,
  fetchBillableTaxInvoices,
  fetchReceivedInvoices,
  fetchUnbilledInvoices,
  updateBillingDocument,
} from "./actions";
import { BILLING_DOCUMENT_LABELS } from "@/lib/types";
import type {
  BillableBillingNoteItem,
  BillableQuotation,
  BillableTaxInvoice,
  BillingDocumentDetail,
  BillingDocumentType,
  Customer,
  FinishedGood,
  PaymentMethod,
  SalesRep,
  UnbilledInvoice,
} from "@/lib/types";
import type { JobLookupEntry } from "@/lib/data/reference";

const NONE_VALUE = "__none__";
const initialState = { error: null as string | null };
const CREDIT_DAYS_ITEMS = [
  { value: "0", label: "เงินสด" },
  { value: "15", label: "15 วัน" },
  { value: "30", label: "30 วัน" },
];
const INSTALLMENT_ADJUST_ITEMS = [
  { value: "0", label: "ไม่ปรับ" },
  { value: "0.01", label: "+0.01 บาท" },
  { value: "-0.01", label: "-0.01 บาท" },
];
// The company's own receiving account — printed identically on quotations
// (see print-quotation-view.tsx's "ชื่อบัญชี : บริษัท คูนเว จำกัด
// ธนาคารกรุงศรี : 403-0-00726-8"). Auto-filled when โอนเงิน is picked so
// staff don't have to retype the same account every time; only fills
// currently-empty fields, so a deliberately different account isn't
// overwritten.
const DEFAULT_BANK_NAME = "กรุงศรีอยุธยา";
const DEFAULT_BANK_ACCOUNT_NO = "403-0-00726-8";
const PAYMENT_METHODS: PaymentMethod[] = ["เงินสด", "เช็ค", "โอนเงิน", "บัตรเครดิต"];

function addDays(dateStr: string, days: number): string {
  const d = new Date(dateStr);
  // DateInput reports every keystroke while the user is still typing a
  // date (e.g. an incomplete day/month), which briefly produces a string
  // Date can't parse — this is computed on every render, so returning the
  // original text instead of throwing keeps the form usable mid-typing
  // rather than crashing the whole page.
  if (Number.isNaN(d.getTime())) return dateStr;
  d.setDate(d.getDate() + days);
  return d.toISOString().slice(0, 10);
}

// A third source of line items, alongside invoices/quotations: typed
// directly into the document. `key` is a local React key only, never sent
// to the server (the parsed amount is computed fresh there too — never
// trust a client-computed number for what feeds the summary math).
interface ManualItemRow {
  key: string;
  description: string;
  qty: string;
  unit: string;
  unitPrice: string;
  applyWht: boolean;
  // For a line that should reduce the total instead of adding to it (e.g.
  // "รับเงินมัดจำ..." recording a deposit already received against this
  // document) — qty/unitPrice stay entered as plain positive numbers (the
  // shared NumberInput strips a typed "-" outright), and this flag is what
  // actually negates the row's contribution, all the way through to the
  // stored manual_qty (see the submit handler and manualItemAmount below).
  isDeduction: boolean;
  // Typing aid only, never sent: the VAT-inclusive amount already quoted to
  // the customer (e.g. a deposit from the quotation's payment terms). Entering
  // it fills unitPrice with the pre-VAT price that reproduces that exact
  // total — adding VAT back (see manualItemVatInclusiveAmount) lands on it.
  grossTotal?: string;
  // Set when this row was copied from an issued ใบวางบิล's own manual line
  // (see BillableBillingNoteItem/toggleBillingNoteItem below) — lets the
  // checkbox that added it be un-toggled cleanly, and tells the server
  // which source line to mark as already receipted.
  sourceItemId?: string;
  // The source document's own doc_date, carried over so "เอกสารวันที่"
  // on the printed document isn't blank for a copied line — a plain typed
  // manual row has no natural date of its own, so this stays unset there.
  sourceDate?: string;
  // The source document's own doc_no (e.g. its ใบกำกับภาษี number), shown
  // in "เลขที่เอกสาร" instead of the raw typed description for a copied
  // line — staff want the real document number there, not the free text.
  sourceDocNo?: string;
}

// The row's own pre-VAT line total (qty × ราคาต่อหน่วย) — shown next to the
// row itself, same convention as a normal invoice line (VAT is broken out
// once in the document summary, not baked into every line's own figure).
function manualItemAmount(row: ManualItemRow): number {
  const qty = Number(row.qty) || 0;
  const unitPrice = Number(row.unitPrice) || 0;
  const signed = row.isDeduction ? -qty : qty;
  return round2(signed * unitPrice);
}

// What actually feeds the running total/summary — computeBillingDocumentSummary
// (and every other item source: invoices/quotations/tax invoices) treats
// `amount` as VAT-inclusive, so the pre-VAT row total above needs VAT added
// on top here before it's bundled in alongside them.
function manualItemVatInclusiveAmount(row: ManualItemRow): number {
  const computed = round2(manualItemAmount(row) * 1.07);
  // A quoted VAT-inclusive total (see grossTotal) is the amount billed, as
  // long as the price still reproduces it to within a couple of satang: a
  // 2-decimal price can't always land on it (27,656.06 comes out 27,656.05 or
  // .07), and the quotation's own figure is the one the customer was told.
  const gross = round2(Number(row.grossTotal) || 0);
  if (gross > 0 && Math.abs(gross - Math.abs(computed)) <= 0.02) return computed < 0 ? -gross : gross;
  return computed;
}

// The document total this row alone would produce, through the same summary
// math the document uses — what a quoted VAT-inclusive amount has to match.
function manualItemTotalAfterVat(row: ManualItemRow): number {
  const summary = computeBillingDocumentSummary(
    [{ amount: manualItemVatInclusiveAmount(row), applyWht: false }],
    0,
    0,
    0,
    0,
    0,
    0,
    false,
    true,
  );
  return summary.totalAfterVat;
}

export function BillingDocumentForm({
  docType,
  customers,
  salesReps,
  jobNoSuggestions = [],
  jobNoLookup = {},
  finishedGoods = [],
  listPath,
  mode = "create",
  docId,
  initialData,
  initialJobNo,
}: {
  // Create mode only: a JOB NO. to have picked on arrival (see the effect below).
  initialJobNo?: string;
  docType: BillingDocumentType;
  customers: Customer[];
  salesReps: SalesRep[];
  // Only used in create mode (edit mode fixes the customer, so the JOB NO.
  // picker isn't rendered there) — optional so the edit route doesn't need
  // to fetch data its form usage never reads.
  jobNoSuggestions?: string[];
  jobNoLookup?: Record<string, JobLookupEntry>;
  // Only meaningful (and only rendered) when docType === "tax_invoice" —
  // ออกใบกำกับภาษี is the one document type that automatically deducts
  // finished-goods stock, per the user's explicit "ตัดกับบิลขาย...ตอนออก
  // ใบกำกับภาษี...ตัดอัตโนมัติ" requirement.
  finishedGoods?: FinishedGood[];
  listPath: string;
  mode?: "create" | "edit";
  docId?: string;
  initialData?: BillingDocumentDetail;
}) {
  const router = useRouter();
  // ใบวางบิล and ใบเสร็จรับเงิน both browse issued ใบกำกับภาษี directly
  // instead of the quotations behind them (per the user's explicit
  // "ไม่ต้องผ่านใบเสนอราคา" request, extended from ใบวางบิล to ใบเสร็จรับเงิน).
  // ใบกำกับภาษี browses issued ใบวางบิล the same way — this company issues
  // ใบวางบิล first and only issues ใบกำกับภาษี once payment is actually in
  // hand, per the user's "ดึงรายการสินค้าจากใบวางบิลไม่ได้" report. ใบแจ้งหนี้
  // is the one type that still only ever bills a quotation/payment directly.
  const usesTaxInvoiceSource = docType === "billing_note" || docType === "receipt" || docType === "tax_invoice";
  // The shared picker's own label/help text below reads generically as
  // "ใบกำกับภาษี" — this is the one doc type where the browsed documents are
  // ใบวางบิล instead, so its copy needs its own case.
  const taxInvoiceSourceIsBillingNotes = docType === "tax_invoice";
  // ใบเสร็จรับเงิน and ใบแจ้งหนี้'s create forms both ask up front whether
  // this document is collecting/billing against existing records (can
  // combine several — a tax invoice/ใบวางบิล for a receipt, an unbilled
  // payment for an invoice), or something else entirely (a deposit,
  // advance payment, etc. with no underlying document) — the two sections
  // further down are mutually exclusive based on this choice, matching the
  // reference dialog. Not asked in edit mode (the existing items already
  // imply which kind it is) or for billing_note/tax_invoice (they only
  // ever have one source to begin with). ใบเสร็จรับเงิน is no longer asked
  // either: it always shows the tax-invoice picker, the typed lines and the
  // deposit deduction together (sourceKind stays null).
  const needsSourceKindChoice = docType === "invoice" && mode === "create";
  const [sourceKind, setSourceKind] = useState<"existing" | "other" | null>(null);
  // Every doc type but ใบเสร็จรับเงิน only ever sets this via the top JOB
  // NO. picker at creation time (see job_no_picker below) — starts blank
  // and is never restored on edit, since that picker doesn't render there.
  // ใบเสร็จรับเงิน is the exception: it gets its own always-visible field
  // instead (see the ลูกค้า section below), so its value needs restoring on
  // edit like any other saved field.
  const [jobNo, setJobNo] = useState(() => (docType === "receipt" ? (initialData?.jobNo ?? "") : ""));
  // Blocks submit when a freshly hand-typed line (no sourceItemId — i.e.
  // not copied forward from an already-tracked document, which already
  // resolves its own JOB via the server's chain lookup) has no Job
  // reference anywhere on the document. Per explicit feedback: staff
  // typing e.g. "รับเงินมัดจำ ของใบเสนอราคาเลขที่ QT..." by hand instead of
  // using the เลขที่ Job picker is exactly what left several real documents
  // with no way to ever find their JOB again — see the SQL fixes this
  // session applied to JB2609191's billing/tax invoice documents.
  const [clientError, setClientError] = useState<string | null>(null);
  const [docNo, setDocNo] = useState(initialData?.docNo ?? "");
  const [customerId, setCustomerId] = useState(initialData?.customerId ?? "");
  const [customerName, setCustomerName] = useState(initialData?.customerName ?? "");
  const [invoices, setInvoices] = useState<UnbilledInvoice[]>([]);
  // Powers the "เลือกใบแจ้งหนี้มัดจำ" picker next to the deposit-deduction
  // fields below — this customer's own already-received installments.
  const [receivedInvoices, setReceivedInvoices] = useState<UnbilledInvoice[]>([]);
  // Which of the above are ticked as "this is a deposit being deducted" —
  // supports ticking more than one (e.g. 2 prior installments both already
  // received), summing into depositDeductionAmount/InvoiceNo below. Those
  // two fields stay independently editable afterward (e.g. for a deposit
  // that isn't a real `payments` row at all, like one referenced only by a
  // ใบวางบิล/ใบกำกับภาษี doc_no), so this set is just a convenience, not the
  // thing actually submitted.
  const [selectedDepositInvoices, setSelectedDepositInvoices] = useState<Set<string>>(new Set());
  // Deposits (by paymentId) the user says had tax withheld — see applyDepositSelection.
  const [depositWhtOn, setDepositWhtOn] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set((initialData?.items ?? []).map((it) => it.paymentId).filter((id): id is string => !!id)),
  );
  const [quotations, setQuotations] = useState<BillableQuotation[]>([]);
  const [selectedQuotations, setSelectedQuotations] = useState<Set<string>>(
    () => new Set((initialData?.items ?? []).map((it) => it.quotationId).filter((id): id is string => !!id)),
  );
  // ใบกำกับภาษี/ใบแจ้งหนี้ only — lets staff bill less than a quotation's
  // full total (e.g. a 50% deposit), keyed by quotationId. Blank means "no
  // override, bill the full amount" — the pre-existing default. Pre-filled
  // in edit mode from whatever was actually billed last time.
  const [quotationAmountOverrides, setQuotationAmountOverrides] = useState<Record<string, string>>(() =>
    Object.fromEntries(
      (initialData?.items ?? [])
        .filter((it): it is typeof it & { quotationId: string } => !!it.quotationId)
        .map((it) => [it.quotationId, String(it.amount)]),
    ),
  );
  // ใบวางบิล only — browsed/selected by tax-invoice id, but each one maps
  // to the same underlying quotationId that createBillingDocument already
  // knows how to bill from (see fetchBillableTaxInvoices).
  const [taxInvoices, setTaxInvoices] = useState<BillableTaxInvoice[]>([]);
  const [selectedTaxInvoices, setSelectedTaxInvoices] = useState<Set<string>>(new Set());
  // ใบเสร็จรับเงิน only — manually-typed ใบวางบิล lines with no
  // quotation/payment to browse by otherwise (see fetchBillableBillingNoteItems).
  // Selecting one copies it into manualItems below, tagged by sourceItemId.
  const [billingNoteItems, setBillingNoteItems] = useState<BillableBillingNoteItem[]>([]);
  const [selectedBillingNoteItems, setSelectedBillingNoteItems] = useState<Set<string>>(new Set());
  const [manualItems, setManualItems] = useState<ManualItemRow[]>(() =>
    (initialData?.items ?? [])
      .filter((it) => it.manualDescription)
      .map((it, i) => ({
        key: `initial-${i}`,
        description: it.manualDescription ?? "",
        qty: String(Math.abs(it.manualQty ?? 1)),
        unit: it.manualUnit ?? "หน่วย",
        unitPrice: String(it.manualUnitPrice ?? 0),
        applyWht: it.applyWht,
        isDeduction: (it.manualQty ?? 1) < 0,
        // The amount saved can differ by a satang from price x qty x 1.07 when
        // it was a quoted total a 2-decimal price couldn't reproduce.
        grossTotal:
          Math.abs(Math.abs(it.amount) - round2(Math.abs((it.manualQty ?? 1) * (it.manualUnitPrice ?? 0)) * 1.07)) > 0 &&
          Math.abs(Math.abs(it.amount) - round2(Math.abs((it.manualQty ?? 1) * (it.manualUnitPrice ?? 0)) * 1.07)) <= 0.02
            ? String(Math.abs(it.amount))
            : undefined,
      })),
  );
  // The user's own reordering of the printed line list (see finalOrder
  // below) — declared up here, ahead of the edit-mode useEffect, which
  // seeds it from the saved document's own line order.
  const [orderOverride, setOrderOverride] = useState<string[]>([]);
  // Which selected invoices/quotations (keyed by paymentId, or quotationId
  // for both the quotations list and the ใบกำกับภาษี-picked-by-tax-invoice
  // list, since both submit as item_quotation_id) count toward the WHT
  // deduction — default is everything included, matching this app's
  // existing behavior before per-line control existed. Manual items track
  // their own applyWht directly on the row instead, since they have no
  // shared id space with the other two lists.
  const [whtExcluded, setWhtExcluded] = useState<Set<string>>(
    () =>
      new Set(
        (initialData?.items ?? [])
          .filter((it) => !it.applyWht && (it.paymentId || it.quotationId))
          .map((it) => (it.paymentId ?? it.quotationId) as string),
      ),
  );
  function toggleWht(key: string) {
    setWhtExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }
  // productId -> quantity to deduct, only ever populated/submitted when
  // docType === "tax_invoice" (see the section below).
  const [finishedGoodQty, setFinishedGoodQty] = useState<Record<string, string>>({});
  const [loadingInvoices, setLoadingInvoices] = useState(mode === "edit");
  const [docDate, setDocDate] = useState(initialData?.docDate ?? new Date().toISOString().slice(0, 10));
  const [creditDays, setCreditDays] = useState(String(initialData?.creditDays ?? 0));
  const [salesRepId, setSalesRepId] = useState(initialData?.salesRepId ?? "");
  const [discountAmount, setDiscountAmount] = useState(String(initialData?.discountAmount ?? 0));
  const [whtPercent, setWhtPercent] = useState(String(initialData?.whtPercent ?? 0));
  const [retentionPercent, setRetentionPercent] = useState(String(initialData?.retentionPercent ?? 0));
  // A prior installment/deposit already received — e.g. a ใบกำกับภาษี for a
  // later installment shows the full normal item prices, then this deducts
  // the deposit at the bottom so the printed total is the real remaining
  // balance due. See billing-document-summary.ts.
  const [depositDeductionAmount, setDepositDeductionAmount] = useState(String(initialData?.depositDeductionAmount ?? 0));
  // Which invoice the deposit above was received against — free text,
  // printed next to the deduction line so it reads e.g. "หักเงินมัดจำที่ได้รับ
  // (เลขที่ INV...)" instead of a bare number.
  const [depositDeductionInvoiceNo, setDepositDeductionInvoiceNo] = useState(
    initialData?.depositDeductionInvoiceNo ?? "",
  );
  // WHT already withheld on the deposit(s) above — e.g. a job billed in 2
  // equal installments with the same WHT% withholds half the job's total
  // WHT at deposit time, so this document's own WHT line must only cover
  // the remaining half, not the job's full WHT a second time.
  const [depositWhtAmount, setDepositWhtAmount] = useState(String(initialData?.depositWhtAmount ?? 0));
  // A satang added to / taken off the last installment's total, so it can match
  // the invoice it was billed on (see computeBillingDocumentSummary). Only used
  // by a round-by-round document that deducts a deposit; saved as its
  // rounding_amount.
  const [installmentAdjust, setInstallmentAdjust] = useState(
    initialData?.roundingAmount === 0.01 ? "0.01" : initialData?.roundingAmount === -0.01 ? "-0.01" : "0",
  );
  // ใบเสร็จรับเงิน-only — printed in its payment-method + bank-details footer.
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod | "">(initialData?.paymentMethod ?? "");
  const [bankName, setBankName] = useState(initialData?.bankName ?? "");
  const [paymentReferenceNo, setPaymentReferenceNo] = useState(initialData?.paymentReferenceNo ?? "");
  const [paymentDate, setPaymentDate] = useState(initialData?.paymentDate ?? "");
  const [, startTransition] = useTransition();

  const [state, formAction, pending] = useActionState(async (_prev: typeof initialState, formData: FormData) => {
    if (mode === "edit" && docId) {
      const result = await updateBillingDocument(docType, docId, formData);
      if (!result.error) router.push(`/dashboard/billing-documents/${docType.replace("_", "-")}/view/${docId}`);
      return { error: result.error };
    }
    const result = await createBillingDocument(docType, formData);
    if (!result.error && result.id) {
      router.push(`/dashboard/billing-documents/${docType.replace("_", "-")}/view/${result.id}`);
    }
    return { error: result.error };
  }, initialState);

  // Shared by both entry points into picking a customer — searching by name
  // (CustomerAutocomplete) or by JOB NO. (handleJobNoChange below). `preselectJobNo`
  // pre-checks that one job's own invoice(s) once loaded, since picking a
  // specific job is a strong signal that's the one being billed — the
  // customer's other open invoices still show up, just unchecked, so more
  // can be added to the same bundle if wanted.
  async function pickCustomer(id: string, name: string, preselectJobNo?: string) {
    setCustomerId(id);
    setCustomerName(name);
    setSelected(new Set());
    setSelectedQuotations(new Set());
    setSelectedTaxInvoices(new Set());
    setSelectedBillingNoteItems(new Set());
    setLoadingInvoices(true);
    try {
      const [rows, receivedRows, billableQuotations, billableTaxInvoices, billableBillingNoteItems] = await Promise.all([
        fetchUnbilledInvoices(id),
        fetchReceivedInvoices(id, undefined, docType),
        // The "accepted quotations not yet a real job" picker is hidden in
        // create mode for ใบกำกับภาษี/ใบวางบิล/ใบเสร็จรับเงิน — per feedback,
        // billing that carries real tax/legal weight should always go
        // through a real WALLPOD Project Sales invoice. ใบแจ้งหนี้ is the
        // exception (per the user's explicit "ไม่ดึงรายการใบเสนอราคาที่ยัง
        // ไม่ออกใบแจ้งหนี้ให้" report): it's an informal notice, and is
        // often exactly what's issued BEFORE a deal is formalized as a real
        // job, so it still needs this source. Edit mode fetches it for
        // every type regardless (see the effect below) so an already-saved
        // quotation-sourced line doesn't silently disappear on save.
        docType === "invoice" ? fetchBillableQuotations(name, preselectJobNo) : Promise.resolve([]),
        usesTaxInvoiceSource ? fetchBillableTaxInvoices(id, docType as "billing_note" | "receipt" | "tax_invoice") : Promise.resolve([]),
        usesTaxInvoiceSource ? fetchBillableBillingNoteItems(id, docType as "billing_note" | "receipt" | "tax_invoice") : Promise.resolve([]),
      ]);
      setInvoices(rows);
      setReceivedInvoices(receivedRows);
      setQuotations(billableQuotations);
      setTaxInvoices(billableTaxInvoices);
      setBillingNoteItems(billableBillingNoteItems);
      if (preselectJobNo) {
        const jobRows = rows.filter((r) => r.jobNo === preselectJobNo);
        setSelected(new Set(jobRows.map((r) => r.paymentId)));
        // A job with no recorded installment yet is billed from its own
        // accepted quotation instead — pre-check it too so the amount shows
        // up without having to hunt for it among the customer's other quotes.
        if (jobRows.length === 0) {
          setSelectedQuotations(new Set(billableQuotations.filter((q) => q.forJob).map((q) => q.id)));
        }
      }
    } finally {
      setLoadingInvoices(false);
    }
  }

  function handleCustomerSelect(customer: Customer) {
    setJobNo("");
    void pickCustomer(customer.id, customer.name);
  }

  function handleJobNoChange(value: string) {
    setJobNo(value);
    const match = jobNoLookup[value];
    // A JOB that only exists on a quotation (no project yet) carries just the
    // customer's name, so find the customer record by that name.
    const squash = (s: string) => s.replace(/\s+/g, " ").trim();
    const matchedCustomer = match
      ? match.customerId
        ? { id: match.customerId, name: match.customerName }
        : (() => {
            const found = customers.find((c) => squash(c.name) === squash(match.customerName));
            return found ? { id: found.id, name: found.name } : null;
          })()
      : null;
    if (match && matchedCustomer) {
      // A receipt bundles tax invoices across JOBs, so typing a JOB for the
      // same customer only narrows the list — it never resets what's ticked.
      if (docType === "receipt" && matchedCustomer.id === customerId) return;
      void pickCustomer(matchedCustomer.id, matchedCustomer.name, value);
      // A JOB has exactly one assigned sales rep — a stronger, unambiguous
      // signal than the customer alone (who can have deals across several
      // reps), so this is the one path that auto-fills ผู้ขาย too.
      setSalesRepId(match.salesRepId ?? "");
    }
    // Picking a JOB is a strong signal this invoice is selling everything
    // that JOB produced — pre-fill the deduction quantity for that JOB's
    // finished goods with their full quantity on hand, same "no need to
    // add manually" pattern already used when creating a finished good.
    // Still just a starting number in an editable field, not a commitment.
    if (docType === "tax_invoice" && value) {
      const jobFinishedGoods = finishedGoods.filter((fg) => fg.jobNo === value);
      if (jobFinishedGoods.length > 0) {
        setFinishedGoodQty((prev) => {
          const next = { ...prev };
          for (const fg of jobFinishedGoods) next[fg.id] = String(fg.quantityOnHand);
          return next;
        });
      }
    }
  }

  // Arriving from a ใบกำกับภาษี's "ออกใบเสร็จรับเงิน" button: start with that
  // JOB already picked, exactly as if it had been typed into the JOB NO. field.
  useEffect(() => {
    if (mode !== "create" || !initialJobNo || !jobNoLookup[initialJobNo]) return;
    handleJobNoChange(initialJobNo);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once on arrival
  }, []);

  // Edit mode: customer is fixed (changing it would invalidate the whole
  // invoice bundle), so fetch its open invoices once on mount instead of
  // waiting for a CustomerAutocomplete selection that will never happen.
  useEffect(() => {
    if (mode !== "edit" || !initialData) return;
    let cancelled = false;
    (async () => {
      // Edit mode always keeps the quotation picker available too (unlike
      // create mode, where it's hidden for ใบวางบิล/ใบเสร็จรับเงิน) — a
      // pre-existing item may reference a quotation with no tax invoice
      // issued yet, and that needs somewhere to still show up as selected
      // so saving the form doesn't silently drop it.
      const [rows, receivedRows, billableQuotations, billableTaxInvoices, billableBillingNoteItems] = await Promise.all([
        fetchUnbilledInvoices(initialData.customerId),
        fetchReceivedInvoices(initialData.customerId, docId, docType),
        fetchBillableQuotations(
          initialData.customerName,
          initialData.jobNo,
          (initialData.items ?? []).flatMap((it) => (it.quotationId ? [it.quotationId] : [])),
        ),
        usesTaxInvoiceSource
          ? fetchBillableTaxInvoices(initialData.customerId, docType as "billing_note" | "receipt" | "tax_invoice", docId)
          : Promise.resolve([]),
        usesTaxInvoiceSource
          ? fetchBillableBillingNoteItems(initialData.customerId, docType as "billing_note" | "receipt" | "tax_invoice", docId)
          : Promise.resolve([]),
      ]);
      if (!cancelled) {
        setInvoices(rows);
        setReceivedInvoices(receivedRows);
        setQuotations(billableQuotations);
        setTaxInvoices(billableTaxInvoices);
        setBillingNoteItems(billableBillingNoteItems);
        // The item only stores quotationId — match it back to whichever
        // tax invoice shares that same quotation so its checkbox starts
        // checked, since a tax invoice isn't itself what's persisted. Also
        // requires the candidate's own net payable to match what's actually
        // stored on this line — a quotation can legitimately be referenced
        // by more than one document (e.g. billed directly via a tax invoice
        // AND separately bundled on an unrelated ใบวางบิล), and matching on
        // quotationId alone picked up the wrong candidate's amount in that
        // case, silently replacing this document's own stored total with a
        // different document's when the page loaded (caught via a real
        // mismatch: this line's own ฿3,852 vs a same-quotation ใบวางบิล's
        // ฿3,744 — see JB2609208's incident).
        const existingAmountByQuotationId = new Map(
          (initialData.items ?? [])
            .filter((it): it is typeof it & { quotationId: string } => !!it.quotationId)
            .map((it) => [it.quotationId, it.amount]),
        );
        const matchedQuotationIds = new Set(
          billableTaxInvoices
            .filter((ti) => {
              const existingAmount = existingAmountByQuotationId.get(ti.quotationId);
              // A receipt stores the pre-WHT amount (grossAmount) when it
              // withholds tax itself, the net payable otherwise.
              return (
                existingAmount !== undefined &&
                (Math.abs(existingAmount - ti.netPayable) < 0.01 ||
                  Math.abs(existingAmount - ti.grossAmount) < 0.01 ||
                  (ti.quotationTotal != null && Math.abs(existingAmount - ti.quotationTotal) < 0.01))
              );
            })
            .map((ti) => ti.quotationId),
        );
        setSelectedTaxInvoices(
          new Set(billableTaxInvoices.filter((ti) => matchedQuotationIds.has(ti.quotationId)).map((ti) => ti.id)),
        );
        // Un-check the raw quotation entry once a tax invoice takes over
        // representing it — otherwise both checkboxes stay checked and
        // submit would append the same quotationId twice, saving the same
        // line item twice.
        if (matchedQuotationIds.size > 0) {
          setSelectedQuotations((prev) => {
            const next = new Set(prev);
            for (const qId of matchedQuotationIds) next.delete(qId);
            return next;
          });
        }
        // Seed the reorder list from the saved document's own line order
        // (initialData.items already comes back sorted by sort_order — see
        // getBillingDocumentById) — done here, once every selection set
        // above has resolved, since a quotation-linked line's real key
        // depends on whether it resolved to a taxInvoice or stayed a plain
        // quotation. A manual line's key must match the SAME initial-${i}
        // scheme the manualItems state initializer above already used,
        // computed the same way here since both need it independently.
        let manualIndex = 0;
        const initialOrder = (initialData.items ?? [])
          .map((it) => {
            if (it.paymentId) return `payment:${it.paymentId}`;
            if (it.quotationId) {
              const ti = matchedQuotationIds.has(it.quotationId)
                ? billableTaxInvoices.find((t) => t.quotationId === it.quotationId)
                : undefined;
              return ti ? `taxInvoice:${ti.id}` : `quotation:${it.quotationId}`;
            }
            // Matches the manualItems state initializer's own filter/index
            // exactly (it.manualDescription truthy, indexed within just
            // that subset) — both must agree on the same "initial-${i}" key
            // for a given saved row, or the two would disagree on which row
            // is which.
            if (it.manualDescription) return `manual:initial-${manualIndex++}`;
            return null;
          })
          .filter((key): key is string => key !== null);
        setOrderOverride(initialOrder);
        setLoadingInvoices(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once for the fixed initialData.customerId
  }, []);

  function toggleInvoice(paymentId: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(paymentId)) next.delete(paymentId);
      else next.add(paymentId);
      return next;
    });
  }

  // Recomputes depositDeductionAmount/InvoiceNo/WhtAmount as the sum/
  // joined-list of whichever received invoices are ticked — runs on every
  // toggle so the fields always reflect the current selection; still plain
  // text/number inputs afterward, so a manual tweak (or an entry with no
  // selection at all, e.g. a BL/INV doc_no with no `payments` row behind
  // it) still works. depositWhtAmount sums each ticked invoice's own
  // already-withheld WHT, credited against this document's own WHT so a
  // later installment doesn't withhold the same job's WHT twice.
  // A ใบเสร็จรับเงิน can also say that tax was withheld on a deposit whose own
  // invoice recorded no WHT (the "หัก x%" tick on its row): that WHT is taken
  // out of the deposit's amount (what was really received is net of it) and
  // counted as already withheld, so this receipt only withholds the rest.
  function applyDepositSelection(selected: Set<string>, whtOn: Set<string>) {
    const pct = Number(whtPercent) || 0;
    const picked = receivedInvoices.filter((r) => selected.has(r.paymentId));
    const extraWht = (r: UnbilledInvoice) =>
      whtOn.has(r.paymentId) && !((r.whtAmount ?? 0) > 0) ? round2((r.amount / 1.07) * (pct / 100)) : 0;
    setDepositDeductionAmount(String(round2(picked.reduce((sum, r) => sum + r.amount - extraWht(r), 0))));
    setDepositDeductionInvoiceNo(picked.map((r) => r.invoiceNo).join(", "));
    setDepositWhtAmount(String(round2(picked.reduce((sum, r) => sum + (r.whtAmount ?? 0) + extraWht(r), 0))));
  }

  function toggleDepositInvoice(paymentId: string) {
    const next = new Set(selectedDepositInvoices);
    if (next.has(paymentId)) next.delete(paymentId);
    else next.add(paymentId);
    setSelectedDepositInvoices(next);
    applyDepositSelection(next, depositWhtOn);
  }

  function toggleDepositWht(paymentId: string) {
    const next = new Set(depositWhtOn);
    if (next.has(paymentId)) next.delete(paymentId);
    else next.add(paymentId);
    setDepositWhtOn(next);
    applyDepositSelection(selectedDepositInvoices, next);
  }

  function toggleQuotation(quotationId: string) {
    setSelectedQuotations((prev) => {
      const next = new Set(prev);
      if (next.has(quotationId)) next.delete(quotationId);
      else next.add(quotationId);
      return next;
    });
  }

  function toggleTaxInvoice(taxInvoiceId: string) {
    setSelectedTaxInvoices((prev) => {
      const next = new Set(prev);
      const adding = !next.has(taxInvoiceId);
      if (adding) next.add(taxInvoiceId);
      else next.delete(taxInvoiceId);
      return next;
    });
    // Carry the tax invoice's own WHT rate onto this document automatically
    // — otherwise staff have to remember and re-type a rate that's already
    // on file, and a missed 0% silently drops the deduction entirely (the
    // exact mistake that prompted this). Only when the field is still at
    // its untouched default, so a deliberately different rate for a mixed
    // bundle is never overwritten.
    if (!selectedTaxInvoices.has(taxInvoiceId) && whtPercent === "0") {
      const ti = taxInvoices.find((t) => t.id === taxInvoiceId);
      if (ti && ti.whtPercent > 0) setWhtPercent(String(ti.whtPercent));
    }
  }

  // Copies a ใบวางบิล's manual line onto this document as its own editable
  // manual item, tagged by sourceItemId — un-toggling removes that same
  // tagged row again rather than any manual item the user typed themselves.
  function toggleBillingNoteItem(item: BillableBillingNoteItem) {
    setSelectedBillingNoteItems((prev) => {
      const next = new Set(prev);
      if (next.has(item.id)) {
        next.delete(item.id);
        setManualItems((rows) => rows.filter((r) => r.sourceItemId !== item.id));
      } else {
        next.add(item.id);
        setManualItems((rows) => [
          ...rows,
          {
            key: `bn-item-${item.id}`,
            description: item.description,
            qty: String(Math.abs(item.qty)),
            unit: item.unit,
            unitPrice: String(item.unitPrice),
            // Carry the amount the source line was billed at: a 2-decimal price
            // can be a satang off it (27,656.06 comes back as .07 from price
            // x 1.07), and the ใบแจ้งหนี้ total is what the customer was told.
            grossTotal:
              Math.abs(Math.abs(item.amount) - round2(Math.abs(item.qty * item.unitPrice) * 1.07)) <= 0.02
                ? String(Math.abs(item.amount))
                : undefined,
            applyWht: item.applyWht,
            isDeduction: item.qty < 0,
            sourceItemId: item.id,
            sourceDate: item.billingNoteDate,
            sourceDocNo: item.billingNoteDocNo,
          },
        ]);
      }
      return next;
    });
  }

  function addManualItem() {
    setManualItems((prev) => [
      ...prev,
      {
        key: `manual-${Date.now()}-${prev.length}`,
        description: "",
        qty: "1",
        unit: "หน่วย",
        unitPrice: "0",
        applyWht: true,
        isDeduction: false,
      },
    ]);
  }

  function updateManualItem(
    key: string,
    field: keyof Omit<ManualItemRow, "key" | "applyWht" | "isDeduction" | "grossTotal">,
    value: string,
  ) {
    setManualItems((prev) =>
      prev.map((row) => {
        if (row.key !== key) return row;
        // Hand-editing qty/price makes the quoted total stale — drop it.
        const stale = field === "qty" || field === "unitPrice";
        return { ...row, [field]: value, ...(stale && { grossTotal: undefined }) };
      }),
    );
  }

  function setManualItemGrossTotal(key: string, value: string) {
    setManualItems((prev) =>
      prev.map((row) => {
        if (row.key !== key) return row;
        const gross = Number(value) || 0;
        const qty = Number(row.qty) || 0;
        if (gross <= 0 || qty <= 0) return { ...row, grossTotal: value };
        // The price whose document total (pre-VAT + 7% VAT, as the summary
        // computes it) lands on `gross` — usually round2(gross / 1.07), nudged
        // by a satang or two when that lands off. A few totals (about 1 in 15)
        // can't be hit exactly at all; then the closest one wins and the row
        // shows a note (see manualItemQuotedTotalGap).
        const base = round2(gross / 1.07 / qty);
        const candidates = [0, 0.01, -0.01, 0.02, -0.02].map((d) => round2(base + d));
        const gap = (p: string) => Math.abs(manualItemTotalAfterVat({ ...row, unitPrice: p, grossTotal: value }) - gross);
        const best = candidates.map(String).reduce((a, b) => (gap(b) < gap(a) ? b : a));
        return { ...row, grossTotal: value, unitPrice: best };
      }),
    );
  }

  function toggleManualItemWht(key: string) {
    setManualItems((prev) => prev.map((row) => (row.key === key ? { ...row, applyWht: !row.applyWht } : row)));
  }

  function toggleManualItemDeduction(key: string) {
    setManualItems((prev) => prev.map((row) => (row.key === key ? { ...row, isDeduction: !row.isDeduction } : row)));
  }

  // Payment terms of this customer's quotations (the ones ticked above, or all
  // of them when none is) — a typed line can take its amount straight from one.
  const quotationTermChoices = useMemo(() => {
    const pool = selectedQuotations.size > 0 ? quotations.filter((q) => selectedQuotations.has(q.id)) : quotations;
    return pool.flatMap((q) =>
      q.paymentTerms.map((t, i) => ({
        key: `${q.id}:${i}`,
        docNo: q.docNo,
        label: t.label,
        percent: t.percent,
        amount: t.amount,
      })),
    );
  }, [quotations, selectedQuotations]);

  function removeManualItem(key: string) {
    setManualItems((prev) => {
      // If this row came from the ใบวางบิล picker, un-check it there too —
      // otherwise the checkbox stays checked for a row that no longer exists.
      const row = prev.find((r) => r.key === key);
      if (row?.sourceItemId) {
        setSelectedBillingNoteItems((ids) => {
          const next = new Set(ids);
          next.delete(row.sourceItemId!);
          return next;
        });
      }
      return prev.filter((r) => r.key !== key);
    });
  }

  // Shows automatically whenever a customer is picked — whether via the
  // JOB NO. picker, CustomerAutocomplete, or (edit mode) already fixed —
  // same as the customer name itself already does, so staff can confirm
  // the contact details that will print on the document before issuing it.
  const selectedCustomer = useMemo(() => customers.find((c) => c.id === customerId), [customers, customerId]);

  // Once a JOB is picked, narrow the deduction picker to only that JOB's
  // own finished goods — otherwise every finished good in the system would
  // clutter the list, most of them irrelevant to this invoice. Falls back
  // to showing everything when no JOB is picked (e.g. customer chosen
  // directly), so staff can still deduct manually in that case. A SKU with
  // nothing left on hand can't be deducted from anyway, so it's dropped
  // outright rather than shown as a dead 0-quantity row.
  const relevantFinishedGoods = useMemo(
    () => (jobNo ? finishedGoods.filter((fg) => fg.jobNo === jobNo) : finishedGoods).filter((fg) => fg.quantityOnHand > 0),
    [finishedGoods, jobNo],
  );

  // Same narrowing as relevantFinishedGoods above, for the "ใบกำกับภาษี/
  // ใบวางบิลที่ยังไม่ได้..." picker — a customer can have several open
  // billing documents across different JOBs, and once a specific JOB is
  // picked only that job's items should be offered (per the user's
  // explicit "ให้โชว์เฉพาะ job นี้เท่านั้น" report). Falls back to showing
  // everything when no JOB is picked (customer chosen directly instead).
  const relevantTaxInvoices = useMemo(
    () => (jobNo ? taxInvoices.filter((ti) => ti.jobNo === jobNo) : taxInvoices),
    [taxInvoices, jobNo],
  );
  const relevantBillingNoteItems = useMemo(() => {
    // Excludes a manual line that's really a deposit receipt (its own
    // doc_no already appears in the "หักเงินมัดจำที่ได้รับ" picker below) —
    // per explicit feedback, a deposit already received shouldn't also be
    // offered here as a separate billable item to add to the total; it's
    // credited instead, not billed again.
    //
    // Not for ใบเสร็จรับเงิน: there the deposit's own ใบกำกับภาษี IS the thing
    // being receipted (รับเงินจากใบกำกับภาษี), so hiding it left a deposit
    // invoice with no way to be paid off. A line already receipted is hidden
    // regardless, by getBillableBillingNoteItemsForCustomer's own
    // source_item_id check, so nothing is offered twice.
    const depositDocNos = new Set(receivedInvoices.map((r) => r.invoiceNo));
    const base =
      docType === "receipt" ? billingNoteItems : billingNoteItems.filter((it) => !depositDocNos.has(it.billingNoteDocNo));
    return jobNo ? base.filter((it) => it.jobNo === jobNo) : base;
  }, [billingNoteItems, jobNo, receivedInvoices, docType]);

  // "หักเงินมัดจำที่ได้รับ" offers only deposits of the JOB(S) being billed:
  // the JOB picked on the form, or else the JOBs of the invoices/quotations/
  // items ticked so far. With neither (customer picked directly, nothing
  // chosen yet) every deposit of the customer is listed so one can still be
  // found. A deposit already ticked always stays visible.
  const visibleReceivedInvoices = useMemo(() => {
    const jobs = new Set<string>();
    if (jobNo) {
      jobs.add(jobNo);
    } else {
      for (const inv of invoices) if (selected.has(inv.paymentId) && inv.jobNo) jobs.add(inv.jobNo);
      for (const q of quotations) if (selectedQuotations.has(q.id) && q.jobNumber) jobs.add(q.jobNumber);
      for (const ti of taxInvoices) if (selectedTaxInvoices.has(ti.id) && ti.jobNo) jobs.add(ti.jobNo);
      for (const it of billingNoteItems) if (selectedBillingNoteItems.has(it.id) && it.jobNo) jobs.add(it.jobNo);
    }
    if (jobs.size === 0) return receivedInvoices;
    return receivedInvoices.filter(
      (r) => selectedDepositInvoices.has(r.paymentId) || (r.jobNo != null && jobs.has(r.jobNo)),
    );
  }, [
    receivedInvoices,
    jobNo,
    invoices,
    selected,
    quotations,
    selectedQuotations,
    taxInvoices,
    selectedTaxInvoices,
    billingNoteItems,
    selectedBillingNoteItems,
    selectedDepositInvoices,
  ]);

  const selectedItems = useMemo(
    () => [
      ...invoices
        .filter((inv) => selected.has(inv.paymentId))
        .map((inv) => ({ amount: inv.amount, applyWht: !whtExcluded.has(inv.paymentId) })),
      ...quotations
        .filter((q) => selectedQuotations.has(q.id))
        .map((q) => ({
          amount: Number(quotationAmountOverrides[q.id]) > 0 ? Number(quotationAmountOverrides[q.id]) : q.total,
          applyWht: !whtExcluded.has(q.id),
        })),
      // Estimate for the preview — the actual saved amount is always the
      // underlying quotation's live total (createBillingDocument re-fetches
      // it fresh), which matches netPayable exactly unless the tax invoice
      // itself carried its own discount/WHT/retention.
      ...taxInvoices
        .filter((ti) => selectedTaxInvoices.has(ti.id))
        .map((ti) => {
          const applyWht = !whtExcluded.has(ti.quotationId);
          // A receipt that withholds tax itself carries the invoice's pre-WHT
          // amount (see receiptLineAmount in actions.ts) — matches what is saved.
          const withholdsHere = docType === "receipt" && applyWht && Number(whtPercent) > 0;
          // A ใบกำกับภาษี/ใบแจ้งหนี้ is saved at the quotation's own total, so the
          // preview uses that too — the source document's figure may already be
          // net of WHT, which would shrink the base and the WHT with it.
          const billsQuotationTotal = docType === "tax_invoice" || docType === "invoice";
          return {
            amount: billsQuotationTotal && ti.quotationTotal != null ? ti.quotationTotal : withholdsHere ? ti.grossAmount : ti.netPayable,
            applyWht,
          };
        }),
      ...manualItems
        .filter((row) => row.description.trim())
        .map((row) => ({ amount: manualItemVatInclusiveAmount(row), applyWht: row.applyWht })),
    ],
    [
      invoices,
      selected,
      quotations,
      selectedQuotations,
      quotationAmountOverrides,
      taxInvoices,
      selectedTaxInvoices,
      manualItems,
      whtExcluded,
      docType,
      whtPercent,
    ],
  );
  // A new document, or one first saved on/after the round-by-round cutoff,
  // calculates a later installment's VAT/WHT per round; an older one keeps
  // the whole-job calculation (plus its satang rounding) so it never shifts.
  const splitRounds = usesSplitRounds(mode === "create" ? null : initialData?.createdAt, docType);
  const exactTotal = usesExactTotal(mode === "create" ? null : initialData?.createdAt);
  // Only a round-by-round document that deducts a deposit has an installment
  // to adjust.
  const canAdjustInstallment = splitRounds && (Number(depositDeductionAmount) || 0) > 0;
  const installmentAdjustAmount = canAdjustInstallment ? Number(installmentAdjust) || 0 : 0;
  const summary = useMemo(() => {
    const base = computeBillingDocumentSummary(
      selectedItems,
      Number(discountAmount) || 0,
      Number(whtPercent) || 0,
      Number(retentionPercent) || 0,
      Number(depositDeductionAmount) || 0,
      Number(depositWhtAmount) || 0,
      installmentAdjustAmount,
      splitRounds,
      exactTotal,
    );
    return splitRounds ? base : withSatangRounding(base);
  }, [selectedItems, discountAmount, whtPercent, retentionPercent, depositDeductionAmount, depositWhtAmount, installmentAdjustAmount, splitRounds, exactTotal]);

  // The printed line order (per the user's "อยากให้คุมลำดับเองได้" request —
  // items previously printed in whatever order Postgres happened to return
  // them, effectively checkbox click order, which staff had no way to
  // control). `naturalOrderedKeys` is the default order (same grouping as
  // selectedItems above); `orderOverride` holds the user's own reordering,
  // reconciled against whatever's currently selected so a newly-checked
  // item lands at the end and an unchecked one simply drops out, without
  // losing the position of everything else.
  const naturalOrderedKeys = useMemo(
    () => [
      ...invoices.filter((inv) => selected.has(inv.paymentId)).map((inv) => `payment:${inv.paymentId}`),
      ...quotations.filter((q) => selectedQuotations.has(q.id)).map((q) => `quotation:${q.id}`),
      ...taxInvoices.filter((ti) => selectedTaxInvoices.has(ti.id)).map((ti) => `taxInvoice:${ti.id}`),
      ...manualItems.filter((row) => row.description.trim()).map((row) => `manual:${row.key}`),
    ],
    [invoices, selected, quotations, selectedQuotations, taxInvoices, selectedTaxInvoices, manualItems],
  );
  const finalOrder = useMemo(() => {
    const overrideSet = new Set(orderOverride);
    const stillSelected = orderOverride.filter((k) => naturalOrderedKeys.includes(k));
    const newlySelected = naturalOrderedKeys.filter((k) => !overrideSet.has(k));
    return [...stillSelected, ...newlySelected];
  }, [naturalOrderedKeys, orderOverride]);

  function moveOrderedItem(key: string, direction: -1 | 1) {
    const idx = finalOrder.indexOf(key);
    const newIdx = idx + direction;
    if (idx === -1 || newIdx < 0 || newIdx >= finalOrder.length) return;
    const next = [...finalOrder];
    [next[idx], next[newIdx]] = [next[newIdx], next[idx]];
    setOrderOverride(next);
  }

  // Human-readable label for the reorder list — mirrors how each source's
  // own picker row already describes itself elsewhere in this form.
  function orderedItemLabel(key: string): string {
    const [type, id] = key.split(":");
    if (type === "payment") {
      const inv = invoices.find((i) => i.paymentId === id);
      return inv ? `${inv.invoiceNo}${inv.jobNo ? ` — ${inv.jobNo}` : ""}` : key;
    }
    if (type === "quotation") {
      const q = quotations.find((q) => q.id === id);
      return q ? `${q.docNo} — ${q.projectName}` : key;
    }
    if (type === "taxInvoice") {
      const ti = taxInvoices.find((t) => t.id === id);
      return ti ? `${ti.docNo}${ti.jobNo ? ` — ${ti.jobNo}` : ""}` : key;
    }
    const row = manualItems.find((m) => m.key === id);
    return row ? row.description : key;
  }

  const dueDate = addDays(docDate, Number(creditDays) || 0);
  const salesRepItems = [
    { value: NONE_VALUE, label: "— ไม่ระบุ —" },
    ...salesReps.map((r) => ({ value: r.id, label: r.name })),
  ];
  return (
    <>
      {needsSourceKindChoice && sourceKind === null && (
        <Dialog open onOpenChange={(next) => !next && router.push(listPath)}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>ประเภทใบแจ้งหนี้</DialogTitle>
            </DialogHeader>
            <DialogBody className="space-y-2 pb-4">
              <label className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 hover:bg-muted">
                <input
                  type="radio"
                  name="source_kind_choice"
                  className="mt-1 h-4 w-4"
                  checked={false}
                  onChange={() => setSourceKind("existing")}
                />
                <span>
                  <span className="block text-sm font-medium">ออกจากรายการที่ยังไม่ได้แจ้งหนี้ (รวมได้หลายรายการ)</span>
                  <span className="block text-xs text-muted-foreground">สร้างโดยเลือกจากรายการเดียว หรือหลายรายการ</span>
                </span>
              </label>
              <label className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 hover:bg-muted">
                <input
                  type="radio"
                  name="source_kind_choice"
                  className="mt-1 h-4 w-4"
                  checked={false}
                  onChange={() => setSourceKind("other")}
                />
                <span>
                  <span className="block text-sm font-medium">รายการอื่นๆ</span>
                  <span className="block text-xs text-muted-foreground">
                    เช่น เงินประกัน เงินมัดจำ รับเงินล่วงหน้า หรืออื่นๆ
                  </span>
                </span>
              </label>
            </DialogBody>
          </DialogContent>
        </Dialog>
      )}
      <form
      action={formAction}
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        setClientError(null);
        // The เลขที่ Job picker only exists on this document in create mode
        // (non-receipt) or always (receipt) — see its own render guards
        // below. A freshly-typed manual line with no job anywhere on the
        // document can never be found again by JOB later, so this blocks
        // submit rather than silently saving another unlinkable row.
        const jobPickerAvailable = mode === "create" || docType === "receipt";
        const hasUnlinkedManualItem = manualItems.some((row) => row.description.trim() && !row.sourceItemId);
        if (jobPickerAvailable && hasUnlinkedManualItem && !jobNo) {
          setClientError("กรุณาเลือกเลขที่ Job ก่อนบันทึก — มีรายการที่พิมพ์เองโดยไม่ได้ผูกกับเอกสารหรือ Job ใดๆ");
          return;
        }
        // Editing an invoice's customer: the typed name must be one picked
        // from the list, or the hidden customer_id would still be the old one.
        if (
          mode === "edit" &&
          docType === "invoice" &&
          customerName !== (customers.find((c) => c.id === customerId)?.name ?? initialData?.customerName)
        ) {
          setClientError("กรุณาเลือกลูกค้าจากรายการที่ค้นหา");
          return;
        }
        const fd = new FormData(e.currentTarget);
        // The Select's own hidden input mirrors its displayed value
        // (NONE_VALUE when unset), so new FormData(form) would submit that
        // sentinel literally — overwrite with the real state, which is
        // already "" when no sales rep is picked.
        fd.set("sales_rep_id", salesRepId);
        // A round-by-round installment has no ปัดเศษ line (summary.roundingAmount
        // is 0 there); its satang adjustment is what gets stored.
        fd.set("rounding_amount", String(summary.installmentTotal !== null ? installmentAdjustAmount : summary.roundingAmount));
        // For every type but ใบเสร็จรับเงิน this only ever has a value in
        // create mode (edit doesn't render that picker there). ใบเสร็จรับเงิน
        // renders its own field in both modes — see the ลูกค้า section below.
        // Printed as "เลขที่ Job" on the document, and used as the fallback
        // JOB for any of its own lines that have no job of their own (see
        // getBillingDocumentById).
        if (jobNo) fd.set("job_no_ref", jobNo);
        // Printed line position — see migration_086. finalOrder is the
        // user's own (or default) ordering from the "ลำดับรายการที่จะพิมพ์"
        // list above; each category's *_sort_order field is parallel to its
        // own *_id/description field, matching parseBillingDocumentForm's
        // positional zipping on the server.
        const sortIndexOf = (key: string) => {
          const idx = finalOrder.indexOf(key);
          return idx === -1 ? finalOrder.length : idx;
        };
        for (const paymentId of selected) {
          fd.append("item_payment_id", paymentId);
          fd.append("item_payment_apply_wht", String(!whtExcluded.has(paymentId)));
          fd.append("item_payment_sort_order", String(sortIndexOf(`payment:${paymentId}`)));
        }
        for (const quotationId of selectedQuotations) {
          fd.append("item_quotation_id", quotationId);
          fd.append("item_quotation_apply_wht", String(!whtExcluded.has(quotationId)));
          // Partial-billing override — blank/0 means "bill the full amount",
          // the existing default behavior (see quotationAmountOverrides).
          fd.append("item_quotation_amount", quotationAmountOverrides[quotationId] ?? "");
          fd.append("item_quotation_sort_order", String(sortIndexOf(`quotation:${quotationId}`)));
        }
        // Each selected tax invoice submits as its underlying quotationId —
        // createBillingDocument already knows how to bill from that — plus
        // the tax invoice's own id, so the backend can tell WHICH
        // installment this specific tax invoice owns once a quotation can
        // be split across several partial tax invoices.
        for (const taxInvoiceId of selectedTaxInvoices) {
          const ti = taxInvoices.find((t) => t.id === taxInvoiceId);
          if (ti) {
            fd.append("item_quotation_id", ti.quotationId);
            fd.append("item_quotation_apply_wht", String(!whtExcluded.has(ti.quotationId)));
            // The real billing_notes.id of the source document (ti.id is a
            // synthetic per-quotation picker key, not a real row id — see
            // BillableTaxInvoice.sourceDocId).
            fd.append("item_quotation_tax_invoice_ref_id", ti.sourceDocId);
            fd.append("item_quotation_sort_order", String(sortIndexOf(`taxInvoice:${taxInvoiceId}`)));
          }
        }
        for (const row of manualItems) {
          if (!row.description.trim()) continue;
          fd.append("item_manual_description", row.description);
          // Signed here, not on the server — qty/unitPrice are both always
          // entered as plain positive numbers (the shared NumberInput
          // strips a typed "-"), so isDeduction is the only place the sign
          // lives; folding it into the submitted qty means every place that
          // later reads manual_qty back out of the DB (the print view's own
          // self-healing recompute included) sees the negative for free.
          fd.append("item_manual_qty", String(row.isDeduction ? -(Number(row.qty) || 0) : Number(row.qty) || 1));
          fd.append("item_manual_unit", row.unit);
          fd.append("item_manual_unit_price", row.unitPrice);
          fd.append("item_manual_gross", row.grossTotal ?? "");
          fd.append("item_manual_apply_wht", String(row.applyWht));
          fd.append("item_manual_source_id", row.sourceItemId ?? "");
          fd.append("item_manual_date", row.sourceDate ?? "");
          fd.append("item_manual_doc_no", row.sourceDocNo ?? "");
          fd.append("item_manual_sort_order", String(sortIndexOf(`manual:${row.key}`)));
        }
        if (docType === "tax_invoice") {
          for (const [productId, qty] of Object.entries(finishedGoodQty)) {
            if ((Number(qty) || 0) <= 0) continue;
            fd.append("item_finished_good_id", productId);
            fd.append("item_finished_good_qty", qty);
          }
        }
        startTransition(() => formAction(fd));
      }}
      className="grid grid-cols-1 gap-6 lg:grid-cols-2"
    >
      <div className="space-y-4">
        {mode === "edit" && initialData && (
          <div className="space-y-2">
            <Label htmlFor="doc_no">เลขที่เอกสาร</Label>
            <Input id="doc_no" name="doc_no" value={docNo} onChange={(e) => setDocNo(e.target.value)} className="max-w-xs" />
          </div>
        )}

        {(clientError ?? state.error) && (
          <p className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{clientError ?? state.error}</p>
        )}

        {/* ใบเสร็จรับเงิน is deliberately excluded — per feedback, its
            document picker should always start from the customer, since
            one receipt commonly bundles tax invoices across several
            different JOBs for the same company, unlike ใบแจ้งหนี้/
            ใบกำกับภาษี/ใบวางบิล which are each naturally scoped to one JOB. */}
        {mode === "create" && docType !== "receipt" && (
          <div className="space-y-2">
            <Label htmlFor="job_no_picker">เลขที่ Job</Label>
            <JobNoSelect id="job_no_picker" value={jobNo} onChange={handleJobNoChange} jobNos={jobNoSuggestions} />
            <p className="text-xs text-muted-foreground">
              เลือก JOB เพื่อดึงลูกค้าและรายการใบแจ้งหนี้ของ JOB นั้นมาให้อัตโนมัติ (หรือค้นหาลูกค้าด้านล่างแทนก็ได้)
            </p>
          </div>
        )}

        {needsSourceKindChoice && sourceKind !== null && (
          <div className="flex items-center justify-between rounded-lg border bg-muted/30 px-3 py-2 text-sm">
            <span>
              ประเภท:{" "}
              <span className="font-medium">
                {sourceKind === "existing" ? "ออกจากรายการที่ยังไม่ได้แจ้งหนี้" : "รายการอื่นๆ"}
              </span>
            </span>
            <button
              type="button"
              onClick={() => setSourceKind(null)}
              className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
            >
              เปลี่ยนประเภท
            </button>
          </div>
        )}

        {/* ใบเสร็จรับเงิน gets its own always-visible (create AND edit) field
            instead of the top job_no_picker above — that one is hidden here
            since one receipt commonly bundles several different JOBs and
            picking one there would auto-narrow/auto-fill things in a way
            that doesn't fit (see that block's own comment). This is a plain
            reference field instead: no side effects on customer/invoices,
            just what prints as "เลขที่ Job" and backs any of this
            document's own lines that have no job of their own (a manually
            typed line, most commonly). */}
        {docType === "receipt" && (
          <div className="space-y-2">
            <Label htmlFor="job_no_receipt">เลขที่ Job</Label>
            <JobNoSelect
              id="job_no_receipt"
              value={jobNo}
              onChange={mode === "create" ? handleJobNoChange : setJobNo}
              jobNos={jobNoSuggestions}
            />
            <p className="text-xs text-muted-foreground">
              เลือก JOB เพื่อดึงลูกค้าและรายการใบกำกับภาษีของ JOB นั้นมาให้ (ใช้พิมพ์อ้างอิงบนเอกสารด้วย) — บังคับกรอกเฉพาะเมื่อมีรายการที่พิมพ์เอง
            </p>
          </div>
        )}

        <div className="space-y-2">
          <Label htmlFor="customer_id">ลูกค้า</Label>
          <input type="hidden" name="customer_id" value={customerId} />
          {mode === "edit" && docType !== "invoice" ? (
            // Fixed on edit — changing the customer would invalidate the
            // whole open-invoices bundle, so this isn't an editable field.
            // (ใบแจ้งหนี้ is the exception, below: only who it is addressed to
            // changes, its lines stay as they are.)
            <p className="rounded-md border bg-muted/30 px-3 py-2 text-sm">{customerName}</p>
          ) : mode === "edit" ? (
            <>
              <CustomerAutocomplete
                id="customer_id"
                name="_customer_name_display"
                value={customerName}
                onChange={setCustomerName}
                onSelect={(customer) => {
                  setCustomerId(customer.id);
                  setCustomerName(customer.name);
                }}
                customers={customers}
                placeholder="ค้นหาลูกค้า"
                required
              />
              {customerId !== initialData?.customerId && (
                <p className="text-xs text-amber-600">
                  เปลี่ยนลูกค้าของใบแจ้งหนี้นี้ — รายการที่เลือกไว้ในใบยังคงเดิม
                </p>
              )}
            </>
          ) : (
            <CustomerAutocomplete
              id="customer_id"
              name="_customer_name_display"
              value={customerName}
              onChange={setCustomerName}
              onSelect={handleCustomerSelect}
              customers={customers}
              placeholder="ค้นหาลูกค้า"
              required
            />
          )}
          {selectedCustomer && (
            <p className="text-xs text-muted-foreground">
              {selectedCustomer.address ?? "ไม่มีที่อยู่ในระบบ"}
              {" • "}
              เลขผู้เสียภาษี: {selectedCustomer.taxId ?? "—"}
              {" • "}
              โทร. {selectedCustomer.phone ?? "—"}
            </p>
          )}
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div className="space-y-2">
            <Label htmlFor="doc_date">วันที่</Label>
            <DateInput id="doc_date" name="doc_date" value={docDate} onChange={setDocDate} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="credit_days">เครดิต</Label>
            <Select
              name="credit_days"
              items={CREDIT_DAYS_ITEMS}
              value={creditDays}
              onValueChange={(v) => setCreditDays((v as string) ?? "0")}
            >
              <SelectTrigger id="credit_days" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CREDIT_DAYS_ITEMS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="space-y-2">
          <Label>ครบกำหนด</Label>
          <p className="rounded-md border bg-muted/30 px-3 py-2 text-sm">{new Date(dueDate).toLocaleDateString("th-TH")}</p>
        </div>

        <div className="space-y-2">
          <Label htmlFor="sales_rep_id">ผู้ขาย</Label>
          <Select
            name="sales_rep_id"
            items={salesRepItems}
            value={salesRepId || NONE_VALUE}
            onValueChange={(v) => setSalesRepId(v === NONE_VALUE ? "" : ((v as string) ?? ""))}
          >
            <SelectTrigger id="sales_rep_id" className="w-full">
              <SelectValue placeholder="— ไม่ระบุ —" />
            </SelectTrigger>
            <SelectContent>
              {salesRepItems.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="space-y-2">
            <Label htmlFor="discount_amount">ส่วนลด (บาท)</Label>
            <NumberInput
              id="discount_amount"
              name="discount_amount"
              min={0}
              step={0.01}
              value={discountAmount}
              onChange={setDiscountAmount}
            />
          </div>
          <div className="space-y-2">
            <Label htmlFor="wht_percent">หัก ณ ที่จ่าย (%)</Label>
            <NumberInput id="wht_percent" name="wht_percent" min={0} step={0.01} value={whtPercent} onChange={setWhtPercent} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="retention_percent">หักประกันผลงาน (%)</Label>
            <NumberInput
              id="retention_percent"
              name="retention_percent"
              min={0}
              step={0.01}
              value={retentionPercent}
              onChange={setRetentionPercent}
            />
          </div>
        </div>

        {docType === "receipt" && (
          <div className="space-y-4 rounded-lg border p-3">
            <div className="space-y-2">
              <Label>การชำระเงิน</Label>
              <div className="flex flex-wrap gap-2">
                {PAYMENT_METHODS.map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => {
                      setPaymentMethod(m);
                      if (m === "โอนเงิน") {
                        setBankName((prev) => prev || DEFAULT_BANK_NAME);
                        setPaymentReferenceNo((prev) => prev || DEFAULT_BANK_ACCOUNT_NO);
                      }
                    }}
                    className={
                      paymentMethod === m
                        ? "rounded-md border border-primary bg-primary px-3 py-1.5 text-sm text-primary-foreground"
                        : "rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
                    }
                  >
                    {m}
                  </button>
                ))}
              </div>
              <input type="hidden" name="payment_method" value={paymentMethod} />
            </div>
            <div className="grid grid-cols-3 gap-4">
              <div className="space-y-2">
                <Label htmlFor="bank_name">ธนาคาร</Label>
                <Input
                  id="bank_name"
                  name="bank_name"
                  placeholder="เช่น กรุงศรีอยุธยา กระแสรายวัน"
                  value={bankName}
                  onChange={(e) => setBankName(e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="payment_reference_no">เลขที่ (เช็ค/รายการโอน)</Label>
                <Input
                  id="payment_reference_no"
                  name="payment_reference_no"
                  value={paymentReferenceNo}
                  onChange={(e) => setPaymentReferenceNo(e.target.value)}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="payment_date">วันที่ชำระ</Label>
                <DateInput id="payment_date" name="payment_date" value={paymentDate} onChange={setPaymentDate} />
              </div>
            </div>
          </div>
        )}

        <div className="space-y-2">
          <Label htmlFor="note">หมายเหตุ</Label>
          <Textarea id="note" name="note" placeholder="ข้อมูลเพิ่มเติม..." defaultValue={initialData?.note ?? undefined} />
        </div>
      </div>

      <div className="space-y-4">
        {/* ใบเสร็จรับเงิน is deliberately excluded — per feedback, a receipt
            should only ever collect against a real ใบกำกับภาษี, never
            directly against a raw ใบแจ้งหนี้/unbilled payment record.
            ใบแจ้งหนี้ itself hides this when its own create-form choice is
            "other" (a one-off charge, not against any existing record). */}
        {/* Per explicit feedback: once a customer is picked and this source
            turns up empty, showing an empty placeholder box is just noise —
            the other picker(s) below (quotations/tax invoices) already say
            where to look instead, so this section skips rendering entirely
            rather than showing a dead-end "nothing here" state. */}
        {docType !== "receipt" && sourceKind !== "other" && !(customerId && !loadingInvoices && invoices.length === 0) && (
        <div className="space-y-2">
          <Label>รายการใบแจ้งหนี้ที่ยังไม่ได้ชำระ</Label>
          {!customerId ? (
            <div className="rounded-lg border border-dashed p-8 text-center">
              <Package className="mx-auto h-8 w-8 text-muted-foreground" />
              <p className="mt-2 text-sm text-muted-foreground">เลือกลูกค้าก่อนเพื่อดูรายการใบแจ้งหนี้</p>
            </div>
          ) : loadingInvoices ? (
            <p className="text-sm text-muted-foreground">กำลังโหลด...</p>
          ) : (
            <div className="space-y-2">
              {invoices.map((inv) => (
                <label
                  key={inv.paymentId}
                  className="flex cursor-pointer items-center gap-3 rounded-lg border p-2 hover:bg-muted"
                >
                  <input
                    type="checkbox"
                    checked={selected.has(inv.paymentId)}
                    onChange={() => toggleInvoice(inv.paymentId)}
                    className="h-4 w-4"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">
                      {inv.invoiceNo} {inv.jobNo && <span className="text-muted-foreground">— {inv.jobNo}</span>}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {inv.projectName} {inv.invoiceDate && `• ${new Date(inv.invoiceDate).toLocaleDateString("th-TH")}`}
                    </p>
                  </div>
                  {selected.has(inv.paymentId) && Number(whtPercent) > 0 && (
                    <span
                      className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        checked={!whtExcluded.has(inv.paymentId)}
                        onChange={() => toggleWht(inv.paymentId)}
                        className="h-3.5 w-3.5"
                      />
                      หัก {whtPercent}%
                    </span>
                  )}
                  <p className="shrink-0 text-sm font-medium">{formatTHB(inv.amount)}</p>
                </label>
              ))}
            </div>
          )}
        </div>
        )}

        {/* Edit mode fetches this list for every docType regardless (see the
            effect above) so a pre-existing raw-quotation-sourced item still
            shows up as selected instead of silently dropping on save — but
            per explicit feedback, ใบวางบิล/ใบเสร็จรับเงิน shouldn't surface
            this picker when nothing on the document actually needs it
            (today, bills straight from an issued ใบกำกับภาษี/ใบแจ้งหนี้
            instead — see the section below). Showing it only when there's
            a real selected quotation to preserve keeps both true. */}
        {customerId &&
          !loadingInvoices &&
          quotations.length > 0 &&
          (docType === "invoice" || selectedQuotations.size > 0) && (
          <div className="space-y-2">
            <Label>ใบเสนอราคา</Label>
            <p className="text-xs text-muted-foreground">
              เลือกแล้วจะดึงยอดและรายการสินค้าทั้งใบมาให้ — ใช้ออกใบแจ้งหนี้มัดจำก่อนลงผลิต และงวดถัดไปหลังลงผลิตได้
              เลือก JOB ด้านบนเพื่อให้แสดงใบเสนอราคาของ JOB นั้น แม้จะบันทึกเป็นงานจริงใน WALLPOD Project Sales แล้วก็ตาม
            </p>
            <div className="space-y-2">
              {quotations.map((q) => (
                <label key={q.id} className="flex cursor-pointer items-center gap-3 rounded-lg border p-2 hover:bg-muted">
                  <input
                    type="checkbox"
                    checked={selectedQuotations.has(q.id)}
                    onChange={() => toggleQuotation(q.id)}
                    className="h-4 w-4"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">
                      {q.docNo}
                      {q.jobNumber && <span className="text-muted-foreground"> — {q.jobNumber}</span>}
                      {q.status !== "ลูกค้าตอบตกลง" && (
                        <span className="ml-2 rounded border px-1.5 py-0.5 text-xs font-normal text-muted-foreground">
                          {q.status}
                        </span>
                      )}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      {q.projectName} • {new Date(q.quoteDate).toLocaleDateString("th-TH")}
                    </p>
                  </div>
                  {selectedQuotations.has(q.id) && Number(whtPercent) > 0 && (
                    <span
                      className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        checked={!whtExcluded.has(q.id)}
                        onChange={() => toggleWht(q.id)}
                        className="h-3.5 w-3.5"
                      />
                      หัก {whtPercent}%
                    </span>
                  )}
                  {selectedQuotations.has(q.id) ? (
                    <span className="flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
                      <NumberInput
                        className="w-28"
                        placeholder={String(q.total)}
                        min={0}
                        step={0.01}
                        value={quotationAmountOverrides[q.id] ?? ""}
                        onChange={(v) => setQuotationAmountOverrides((prev) => ({ ...prev, [q.id]: v }))}
                      />
                      <span className="text-xs text-muted-foreground">/ {formatTHB(q.total)}</span>
                      {q.paymentTerms.map((term, i) => (
                        <Button
                          key={i}
                          type="button"
                          variant="outline"
                          size="sm"
                          className="h-7 px-2 text-xs"
                          title={`${term.label} — ${formatTHB(term.amount)}`}
                          onClick={() =>
                            setQuotationAmountOverrides((prev) => ({ ...prev, [q.id]: String(term.amount) }))
                          }
                        >
                          {term.percent}%
                        </Button>
                      ))}
                    </span>
                  ) : (
                    <p className="shrink-0 text-sm font-medium">{formatTHB(q.total)}</p>
                  )}
                </label>
              ))}
            </div>
            <p className="text-xs text-muted-foreground">
              แก้ไขจำนวนเงินได้หากต้องการออกเอกสารบางส่วน (เช่น มัดจำ) — เว้นว่างเพื่อออกเต็มจำนวน
            </p>
          </div>
        )}

        {usesTaxInvoiceSource && customerId && !loadingInvoices && sourceKind !== "other" && (
          <div className="space-y-2">
            <Label>
              {taxInvoiceSourceIsBillingNotes
                ? "ใบวางบิลที่ยังไม่ได้ออกใบกำกับภาษี"
                : docType === "receipt"
                  ? "ใบกำกับภาษีที่ยังไม่ได้ออกใบเสร็จ"
                  : "ใบแจ้งหนี้ที่ยังไม่ได้วางบิล"}
            </Label>
            <p className="text-xs text-muted-foreground">
              {taxInvoiceSourceIsBillingNotes
                ? "เลือกใบวางบิลที่ต้องการออกใบกำกับภาษีโดยตรง"
                : docType === "receipt"
                  ? "เลือกใบกำกับภาษีที่ต้องการออกใบเสร็จโดยตรง"
                  : "เลือกใบแจ้งหนี้ที่ต้องการวางบิลโดยตรง"}
            </p>
            {relevantTaxInvoices.length === 0 && relevantBillingNoteItems.length === 0 ? (
              <div className="rounded-lg border border-dashed p-8 text-center">
                <Package className="mx-auto h-8 w-8 text-muted-foreground" />
                <p className="mt-2 text-sm text-muted-foreground">
                  {jobNo && (taxInvoices.length > 0 || billingNoteItems.length > 0)
                    ? `ไม่มีรายการสำหรับ JOB ${jobNo} — ลูกค้ารายนี้มีรายการของ JOB อื่นอยู่`
                    : taxInvoiceSourceIsBillingNotes
                      ? "ลูกค้ารายนี้ไม่มีใบวางบิลที่ยังไม่ได้ออกใบกำกับภาษี"
                      : docType === "receipt"
                        ? "ลูกค้ารายนี้ไม่มีใบกำกับภาษีที่ยังไม่ได้ออกใบเสร็จ"
                        : "ลูกค้ารายนี้ไม่มีใบแจ้งหนี้ที่ยังไม่ได้วางบิล"}
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                {relevantTaxInvoices.map((ti) => (
                  <label key={ti.id} className="flex cursor-pointer items-center gap-3 rounded-lg border p-2 hover:bg-muted">
                    <input
                      type="checkbox"
                      checked={selectedTaxInvoices.has(ti.id)}
                      onChange={() => toggleTaxInvoice(ti.id)}
                      className="h-4 w-4"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">
                        {ti.docNo}
                        {/* This picker mixes ใบกำกับภาษี and ใบแจ้งหนี้ rows only
                            when billing a ใบวางบิล (see sourceDocTypes in
                            getBillableTaxInvoicesForCustomer) — tagged per row
                            there so the section's own generic label doesn't
                            misdescribe a row that's actually the other type. */}
                        {!taxInvoiceSourceIsBillingNotes && docType !== "receipt" && (
                          <span className="text-muted-foreground"> ({ti.docType === "invoice" ? "ใบแจ้งหนี้" : "ใบกำกับภาษี"})</span>
                        )}
                        {ti.jobNo && <span className="text-muted-foreground"> — {ti.jobNo}</span>}
                      </p>
                      <p className="truncate text-xs text-muted-foreground">{new Date(ti.docDate).toLocaleDateString("th-TH")}</p>
                    </div>
                    {selectedTaxInvoices.has(ti.id) && Number(whtPercent) > 0 && (
                      <span
                        className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <input
                          type="checkbox"
                          checked={!whtExcluded.has(ti.quotationId)}
                          onChange={() => toggleWht(ti.quotationId)}
                          className="h-3.5 w-3.5"
                        />
                        หัก {whtPercent}%
                      </span>
                    )}
                    <p className="shrink-0 text-sm font-medium">{formatTHB(ti.netPayable)}</p>
                  </label>
                ))}
                {relevantBillingNoteItems.map((item) => (
                  <label key={item.id} className="flex cursor-pointer items-center gap-3 rounded-lg border p-2 hover:bg-muted">
                    <input
                      type="checkbox"
                      checked={selectedBillingNoteItems.has(item.id)}
                      onChange={() => toggleBillingNoteItem(item)}
                      className="h-4 w-4"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">
                        {item.billingNoteDocNo}
                        {item.jobNo && <span className="text-muted-foreground"> — {item.jobNo}</span>}
                        <span className="text-muted-foreground"> — {item.description}</span>
                      </p>
                      <p className="truncate text-xs text-muted-foreground">
                        {new Date(item.billingNoteDate).toLocaleDateString("th-TH")}
                      </p>
                    </div>
                    <p className="shrink-0 text-sm font-medium">{formatTHB(item.amount)}</p>
                  </label>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Typed lines are available in every mode (they used to be hidden under
            "ออกจากรายการที่ยังไม่ได้แจ้งหนี้"), so a typed line like "มัดจำ 50%"
            can take its amount from a quotation next to the quotation picker. */}
        {(
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label>รายการที่พิมพ์เอง</Label>
            <Button type="button" size="sm" variant="outline" onClick={addManualItem}>
              <Plus className="h-3.5 w-3.5" />
              เพิ่มรายการ
            </Button>
          </div>
          {manualItems.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              ใช้เมื่อไม่มีใบแจ้งหนี้หรือใบเสนอราคาให้ดึง — พิมพ์ชื่อสินค้า/บริการ จำนวน และราคาต่อหน่วยเอง
            </p>
          ) : (
            <div className="space-y-2">
              {manualItems.map((row) => (
                <div key={row.key} className="flex items-start gap-2 rounded-lg border p-2">
                  <div className="grid flex-1 grid-cols-4 gap-2">
                    <Input
                      className="col-span-4 sm:col-span-1"
                      placeholder="ชื่อสินค้า/บริการ"
                      value={row.description}
                      onChange={(e) => updateManualItem(row.key, "description", e.target.value)}
                    />
                    <NumberInput
                      placeholder="จำนวน"
                      min={0}
                      step={0.01}
                      value={row.qty}
                      onChange={(v) => updateManualItem(row.key, "qty", v)}
                    />
                    <Input
                      placeholder="หน่วย"
                      value={row.unit}
                      onChange={(e) => updateManualItem(row.key, "unit", e.target.value)}
                    />
                    <NumberInput
                      placeholder="ราคาต่อหน่วย"
                      min={0}
                      step={0.01}
                      value={row.unitPrice}
                      onChange={(v) => updateManualItem(row.key, "unitPrice", v)}
                    />
                    <div className="col-span-4 flex items-center gap-2 text-xs text-muted-foreground">
                      <span className="shrink-0">หรือกรอกยอดรวม VAT ที่แจ้งลูกค้า (เช่น งวดมัดจำในใบเสนอราคา)</span>
                      <NumberInput
                        className="w-36"
                        placeholder="ยอดรวม VAT"
                        min={0}
                        step={0.01}
                        value={row.grossTotal ?? ""}
                        onChange={(v) => setManualItemGrossTotal(row.key, v)}
                      />
                      <span className="shrink-0">ระบบคำนวณราคาต่อหน่วยให้</span>
                      {quotationTermChoices.length > 0 && (
                        <span className="flex flex-wrap items-center gap-1">
                          <span className="shrink-0">หรือดึงจากใบเสนอราคา:</span>
                          {quotationTermChoices.map((c) => (
                            <Button
                              key={c.key}
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-7 px-2 text-xs"
                              title={`${c.docNo} — ${c.label}`}
                              onClick={() => {
                                setManualItemGrossTotal(row.key, String(c.amount));
                                if (!row.description.trim()) updateManualItem(row.key, "description", c.label);
                              }}
                            >
                              {c.docNo} · {c.percent}% · {formatTHB(c.amount)}
                            </Button>
                          ))}
                        </span>
                      )}
                      {Number(row.grossTotal) > 0 && manualItemTotalAfterVat(row) !== round2(Number(row.grossTotal)) && (
                        <span className="text-destructive">
                          ยอดนี้ทำให้ตรงเป๊ะไม่ได้ ใกล้สุดคือ {formatTHB(manualItemTotalAfterVat(row))}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 pt-2">
                    {row.description.trim() && (
                      <label
                        className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
                        title="ใช้สำหรับรายการที่ต้องหักออกจากยอดรวม เช่น เงินมัดจำที่ได้รับมาแล้ว"
                      >
                        <input
                          type="checkbox"
                          checked={row.isDeduction}
                          onChange={() => toggleManualItemDeduction(row.key)}
                          className="h-3.5 w-3.5"
                        />
                        หัก (ลบออกจากยอดรวม)
                      </label>
                    )}
                    {row.description.trim() && Number(whtPercent) > 0 && (
                      <label className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
                        <input
                          type="checkbox"
                          checked={row.applyWht}
                          onChange={() => toggleManualItemWht(row.key)}
                          className="h-3.5 w-3.5"
                        />
                        หัก {whtPercent}%
                      </label>
                    )}
                    <span
                      className={`w-20 shrink-0 text-right text-sm font-medium ${row.isDeduction ? "text-destructive" : ""}`}
                    >
                      {formatTHB(manualItemAmount(row))}
                    </span>
                    <Button type="button" size="icon-sm" variant="outline" onClick={() => removeManualItem(row.key)}>
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        )}

        {docType === "tax_invoice" && relevantFinishedGoods.length > 0 && (
          <div className="space-y-2">
            <Label>หักสต๊อกสินค้าสำเร็จรูป</Label>
            <p className="text-xs text-muted-foreground">
              เมื่อออกใบกำกับภาษีนี้ ระบบจะตัดสต๊อกสินค้าสำเร็จรูปที่เลือกไว้ให้อัตโนมัติ (ไม่บังคับ — เว้นว่างได้ถ้าไม่ต้องการตัดสต๊อก)
            </p>
            <div className="max-h-64 space-y-2 overflow-y-auto">
              {relevantFinishedGoods.map((fg) => (
                <div key={fg.id} className="flex items-center gap-3 rounded-lg border p-2">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium">
                      <span className="text-muted-foreground">{fg.sku}</span> {fg.name}{" "}
                      {fg.jobNo && <span className="text-muted-foreground">— {fg.jobNo}</span>}
                    </p>
                    <p className="truncate text-xs text-muted-foreground">
                      คงเหลือ {fg.quantityOnHand} {[fg.thickness, fg.size, fg.color].filter(Boolean).join(" / ")}
                    </p>
                  </div>
                  <NumberInput
                    className="w-24 shrink-0"
                    placeholder="0"
                    min={0}
                    step={0.01}
                    value={finishedGoodQty[fg.id] ?? ""}
                    onChange={(v) => setFinishedGoodQty((prev) => ({ ...prev, [fg.id]: v }))}
                  />
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Hidden per explicit feedback (taxInvoice:-sourced keys weren't
            resolving to a readable label here) — the ordering state/
            submission itself stays wired up unchanged, just not shown/
            editable in this UI for now. */}
        {false && finalOrder.length > 1 && (
          <div className="space-y-2">
            <Label>ลำดับรายการที่จะพิมพ์</Label>
            <p className="text-xs text-muted-foreground">ใช้ลูกศรสลับลำดับรายการก่อน-หลังตามที่ต้องการให้ขึ้นบนเอกสาร</p>
            <div className="space-y-1.5">
              {finalOrder.map((key, i) => (
                <div key={key} className="flex items-center gap-2 rounded-lg border p-2 text-sm">
                  <span className="w-5 shrink-0 text-center text-muted-foreground">{i + 1}</span>
                  <span className="min-w-0 flex-1 truncate">{orderedItemLabel(key)}</span>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="outline"
                    disabled={i === 0}
                    onClick={() => moveOrderedItem(key, -1)}
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="outline"
                    disabled={i === finalOrder.length - 1}
                    onClick={() => moveOrderedItem(key, 1)}
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="space-y-2 rounded-lg border p-3">
          <Label htmlFor="deposit_deduction_amount">หักเงินมัดจำที่ได้รับ</Label>
          {visibleReceivedInvoices.length > 0 && (
            <div className="space-y-2">
              <p className="text-xs text-muted-foreground">ติ๊กเลือกงวดที่รับมัดจำมาแล้ว (เลือกได้มากกว่า 1 งวด) เพื่อกรอกยอด/เลขที่ให้อัตโนมัติ</p>
              <div className="space-y-1.5">
                {visibleReceivedInvoices.map((inv) => (
                  <label
                    key={inv.paymentId}
                    className="flex cursor-pointer items-center gap-3 rounded-lg border p-2 hover:bg-muted"
                  >
                    <input
                      type="checkbox"
                      checked={selectedDepositInvoices.has(inv.paymentId)}
                      onChange={() => toggleDepositInvoice(inv.paymentId)}
                      className="h-4 w-4"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">
                        {inv.invoiceNo} {inv.jobNo && <span className="text-muted-foreground">— {inv.jobNo}</span>}
                      </p>
                      <p className="truncate text-xs text-muted-foreground">
                        {inv.projectName} {inv.invoiceDate && `• ${new Date(inv.invoiceDate).toLocaleDateString("th-TH")}`}
                      </p>
                    </div>
                    {docType === "receipt" &&
                      selectedDepositInvoices.has(inv.paymentId) &&
                      Number(whtPercent) > 0 &&
                      !((inv.whtAmount ?? 0) > 0) && (
                        <span
                          className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            type="checkbox"
                            checked={depositWhtOn.has(inv.paymentId)}
                            onChange={() => toggleDepositWht(inv.paymentId)}
                            className="h-3.5 w-3.5"
                          />
                          หัก {whtPercent}%
                        </span>
                      )}
                    <p className="shrink-0 text-sm font-medium">{formatTHB(inv.amount)}</p>
                  </label>
                ))}
              </div>
            </div>
          )}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div className="space-y-2">
              <Label htmlFor="deposit_deduction_amount" className="text-xs text-muted-foreground">
                จำนวนเงิน (บาท)
              </Label>
              <NumberInput
                id="deposit_deduction_amount"
                name="deposit_deduction_amount"
                min={0}
                step={0.01}
                value={depositDeductionAmount}
                onChange={setDepositDeductionAmount}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="deposit_deduction_invoice_no" className="text-xs text-muted-foreground">
                เลขที่เอกสารมัดจำ
              </Label>
              <Input
                id="deposit_deduction_invoice_no"
                name="deposit_deduction_invoice_no"
                placeholder="เลขที่เอกสารมัดจำ"
                value={depositDeductionInvoiceNo}
                onChange={(e) => setDepositDeductionInvoiceNo(e.target.value)}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="deposit_wht_amount" className="text-xs text-muted-foreground">
                หัก ณ ที่จ่ายที่หักไปแล้ว (บาท)
              </Label>
              <NumberInput
                id="deposit_wht_amount"
                name="deposit_wht_amount"
                min={0}
                step={0.01}
                value={depositWhtAmount}
                onChange={setDepositWhtAmount}
              />
            </div>
          </div>
        </div>

        {summary.installmentTotal !== null && summary.installmentPreVat !== null && summary.installmentVat !== null ? (
          // A later installment is its own round: the whole total and the deposit
          // are shown, but VAT 7% and WHT are worked out on the remainder alone.
          <div className="space-y-1 rounded-lg border p-3 text-sm">
            <div className="flex justify-between">
              <span className="text-muted-foreground">รวมเป็นเงิน</span>
              <span>{formatTHB(summary.afterDiscount)}</span>
            </div>
            <div className="flex justify-between text-destructive">
              <span>หักมัดจำ{depositDeductionInvoiceNo && ` (เลขที่ ${depositDeductionInvoiceNo})`}</span>
              <span>{formatTHB(round2(summary.afterDiscount - summary.installmentPreVat))}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">ยอดคงเหลือหลังหักมัดจำ</span>
              <span>{formatTHB(summary.installmentPreVat)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">ภาษีมูลค่าเพิ่ม 7%</span>
              <span>{formatTHB(summary.installmentVat)}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-muted-foreground">จำนวนเงินรวม</span>
              <span>{formatTHB(summary.installmentTotal)}</span>
            </div>
            <div className="flex items-center justify-between gap-3">
              <span className="text-muted-foreground">
                ปรับยอดงวดนี้ (ให้เท่าใบแจ้งหนี้ที่ออกไปแล้ว)
              </span>
              <Select
                items={INSTALLMENT_ADJUST_ITEMS}
                value={installmentAdjust}
                onValueChange={(v) => setInstallmentAdjust((v as string) ?? "0")}
              >
                <SelectTrigger id="installment_adjust" className="w-32">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {INSTALLMENT_ADJUST_ITEMS.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {Number(whtPercent) > 0 && (
              <div className="flex justify-between text-destructive">
                <span>หัก ณ ที่จ่าย {whtPercent}%</span>
                <span>{formatTHB(summary.whtAmountThisRound)}</span>
              </div>
            )}
            {Number(retentionPercent) > 0 && (
              <div className="flex justify-between text-destructive">
                <span>หักประกันผลงาน {retentionPercent}%</span>
                <span>{formatTHB(summary.retentionAmount)}</span>
              </div>
            )}
            <div className="flex justify-between border-t pt-1 text-base font-semibold">
              <span>จำนวนเงินรวมทั้งสิ้น</span>
              <span>{formatTHB(summary.netPayable)}</span>
            </div>
          </div>
        ) : (
        <div className="space-y-1 rounded-lg border p-3 text-sm">
          <div className="flex justify-between">
            <span className="text-muted-foreground">รวมเป็นเงิน</span>
            <span>{formatTHB(summary.subtotal)}</span>
          </div>
          {summary.discountAmount > 0 && (
            <>
              <div className="flex justify-between text-destructive">
                <span>หักส่วนลด</span>
                <span>{formatTHB(summary.discountAmount)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-muted-foreground">จำนวนเงินรวมหลังหักส่วนลด</span>
                <span>{formatTHB(summary.afterDiscount)}</span>
              </div>
            </>
          )}
          <div className="flex justify-between">
            <span className="text-muted-foreground">ภาษีมูลค่าเพิ่ม 7%</span>
            <span>{formatTHB(summary.vat)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-muted-foreground">จำนวนเงินรวม</span>
            <span>{formatTHB(summary.totalAfterVat)}</span>
          </div>
          {Number(whtPercent) > 0 && (
            <div className="flex justify-between text-destructive">
              <span>หัก ณ ที่จ่าย {whtPercent}%</span>
              <span>{formatTHB(summary.whtAmountThisRound)}</span>
            </div>
          )}
          {Number(retentionPercent) > 0 && (
            <div className="flex justify-between text-destructive">
              <span>หักประกันผลงาน {retentionPercent}%</span>
              <span>{formatTHB(summary.retentionAmount)}</span>
            </div>
          )}
          {summary.depositDeductionAmount > 0 && (
            <div className="flex justify-between text-destructive">
              <span>หักเงินมัดจำที่ได้รับ{depositDeductionInvoiceNo && ` (เลขที่ ${depositDeductionInvoiceNo})`}</span>
              <span>{formatTHB(summary.depositDeductionAmount)}</span>
            </div>
          )}
          <div className="flex justify-between border-t pt-1 text-base font-semibold">
            <span>จำนวนเงินรวมทั้งสิ้น</span>
            <span>{formatTHB(summary.netPayable)}</span>
          </div>
        </div>
        )}

        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() =>
              router.push(
                mode === "edit" && docId
                  ? `/dashboard/billing-documents/${docType.replace("_", "-")}/view/${docId}`
                  : listPath,
              )
            }
          >
            ยกเลิก
          </Button>
          <Button
            type="submit"
            disabled={
              pending ||
              (selected.size === 0 &&
                selectedQuotations.size === 0 &&
                selectedTaxInvoices.size === 0 &&
                !manualItems.some((row) => row.description.trim()))
            }
          >
            {pending ? "กำลังบันทึก..." : mode === "edit" ? "บันทึกการแก้ไข" : `ออก${BILLING_DOCUMENT_LABELS[docType]}`}
          </Button>
        </div>
      </div>
      </form>
    </>
  );
}
