"use client";

import { useActionState, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { DateInput } from "@/components/ui/date-input";
import { NumberInput } from "@/components/ui/number-input";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { JobNoSelect } from "@/components/dashboard/job-no-select";
import { cn } from "@/lib/utils";
import { formatTHB } from "@/lib/format";
import { VOUCHER_COST_BUCKETS, costBucketOptionLabel } from "@/lib/job-cost-buckets";
import { createPettyCashTransaction, updatePettyCashTransaction } from "./actions";
import type { PettyCashTransaction, PettyCashTransactionType, WhtFormType, WhtIncomeType } from "@/lib/types";

const initialState: { error: string | null; docNo?: string } = { error: null };

// One row of the cost split: a JOB and its share of the entry's amount.
interface AllocationDraft {
  key: number;
  jobNo: string;
  amount: string;
}
let nextAllocationKey = 1;
function emptyAllocation(): AllocationDraft {
  return { key: nextAllocationKey++, jobNo: "", amount: "" };
}

const WHT_FORM_OPTIONS: { value: WhtFormType; label: string }[] = [
  { value: "ภ.ง.ด.1", label: "ภ.ง.ด.1" },
  { value: "ภ.ง.ด.2", label: "ภ.ง.ด.2" },
  { value: "ภ.ง.ด.3", label: "ภ.ง.ด.3" },
  { value: "ภ.ง.ด.53", label: "ภ.ง.ด.53" },
];

const WHT_INCOME_TYPE_OPTIONS: { value: WhtIncomeType; label: string }[] = [
  { value: "1", label: "1. เงินเดือน ค่าจ้าง ฯลฯ มาตรา 40(1)" },
  { value: "2", label: "2. ค่าธรรมเนียม ค่านายหน้า ฯลฯ มาตรา 40(2)" },
  { value: "3", label: "3. ค่าแห่งลิขสิทธิ์ ฯลฯ มาตรา 40(3)" },
  { value: "4a", label: "4(ก). ดอกเบี้ย ฯลฯ มาตรา 40(4)(ก)" },
  { value: "4b", label: "4(ข). เงินปันผล เงินส่วนแบ่งกำไร ฯลฯ มาตรา 40(4)(ข)" },
  { value: "5", label: "5. ค่าจ้างทำของ/บริการ ตามคำสั่งกรมสรรพากร" },
  { value: "6", label: "6. อื่นๆ" },
];

// Common Thai withholding-tax rates (ภ.ง.ด.3/53 practice: 1% transport,
// 2%/3% services, 5% rent/advertising) — no single rate is universally
// correct, so this stays a picker rather than a hardcoded percentage.
const WHT_RATE_OPTIONS = [
  { value: "0", label: "ไม่มี" },
  { value: "1", label: "1%" },
  { value: "1.5", label: "1.5%" },
  { value: "2", label: "2%" },
  { value: "3", label: "3%" },
  { value: "5", label: "5%" },
];

// Matches the fixed category columns on the real petty-cash reconciliation
// sheet — offered as suggestions (a <datalist>, same free-text-with-
// suggestions pattern as customer/size autocompletes elsewhere) rather than
// a locked list, so a category the business hasn't used yet still works.
const SUGGESTED_CATEGORIES = [
  "ค่าจ้าง-ค่าบริการ",
  "อุปกรณ์สำนักงาน",
  "ค่าโทรศัพท์",
  "ค่าขนส่งสินค้า",
  "ค่าไปรษณีย์",
];

// Same click-to-fill idea as the category suggestions above, just as chips
// instead of a <datalist> — a <textarea> doesn't support the list attribute
// reliably across browsers, so this is a plain button that fills the field
// directly; the text stays fully editable afterward either way.
const DESCRIPTION_SUGGESTIONS: Record<PettyCashTransactionType, string[]> = {
  topup: ["เติมเงินสดย่อยประจำเดือน", "เติมเงินสดย่อยเพิ่มเติม"],
  expense: [
    "ซื้ออุปกรณ์สำนักงาน",
    "ค่าเดินทาง",
    "ค่าส่งเอกสาร/พัสดุ",
    "ค่าอาหาร/เครื่องดื่มรับรอง",
    "ค่าจอดรถ/ทางด่วน",
  ],
};

// Reconstructs the WHT rate picker's initial selection from a saved
// wht_amount — the column only stores the computed amount, not which rate
// produced it, so this backs it out and snaps to the closest known option
// (exact match in practice, since every save already went through this
// same fixed rate list).
function inferWhtRatePercent(whtAmount: number, preVatAmount: number): string {
  if (whtAmount <= 0 || preVatAmount <= 0) return "0";
  const impliedRate = (whtAmount / preVatAmount) * 100;
  let closest = WHT_RATE_OPTIONS[0];
  let closestDiff = Infinity;
  for (const opt of WHT_RATE_OPTIONS) {
    const diff = Math.abs(Number(opt.value) - impliedRate);
    if (diff < closestDiff) {
      closest = opt;
      closestDiff = diff;
    }
  }
  return closest.value;
}

export function PettyCashForm({
  categorySuggestions = SUGGESTED_CATEGORIES,
  recentDescriptions,
  recentBillers = [],
  jobNoSuggestions = [],
  mode = "create",
  transactionId,
  initialData,
}: {
  categorySuggestions?: string[];
  recentDescriptions?: Record<PettyCashTransactionType, string[]>;
  recentBillers?: string[];
  jobNoSuggestions?: string[];
  mode?: "create" | "edit";
  transactionId?: string;
  initialData?: PettyCashTransaction;
}) {
  const router = useRouter();
  const [type, setType] = useState<PettyCashTransactionType>(initialData?.transactionType ?? "expense");
  const round2 = (n: number) => Math.round(n * 100) / 100;
  // A ใช้จ่าย entry can be driven from either end — type the pre-VAT price
  // and the net amount is worked out, or type the net amount and the
  // pre-VAT price is worked out backwards — whichever field was typed in
  // last is the source of truth, the other shows the computed result.
  // Editing an existing ใช้จ่าย always starts from its pre-VAT base: rows
  // saved before that base was stored were entered as the VAT-inclusive
  // total, where amount - vat is exactly that base.
  const startsFromPreVat = initialData?.transactionType === "expense";
  const [source, setSource] = useState<"amount" | "preVat">(startsFromPreVat ? "preVat" : "amount");
  const [amount, setAmount] = useState(initialData ? String(initialData.amount) : "");
  const [preVatInput, setPreVatInput] = useState(() =>
    initialData && startsFromPreVat
      ? String(initialData.preVatAmount ?? round2(initialData.amount - initialData.vatAmount))
      : "",
  );
  const [whtRatePercent, setWhtRatePercent] = useState(() => {
    if (!initialData) return "0";
    const saved = initialData.whtRate === null ? null : String(initialData.whtRate);
    if (saved !== null && WHT_RATE_OPTIONS.some((o) => o.value === saved)) return saved;
    return inferWhtRatePercent(initialData.whtAmount, initialData.preVatAmount ?? initialData.amount - initialData.vatAmount);
  });
  const [whtFormType, setWhtFormType] = useState<string>(initialData?.whtFormType ?? "");
  const [incomeType, setIncomeType] = useState<string>(initialData?.incomeType ?? "5");
  const [allocations, setAllocations] = useState<AllocationDraft[]>(() => {
    if (initialData?.jobAllocations && initialData.jobAllocations.length > 0) {
      return initialData.jobAllocations.map((a) => ({ key: nextAllocationKey++, jobNo: a.jobNo, amount: String(a.amount) }));
    }
    if (initialData?.jobNo) return [{ key: nextAllocationKey++, jobNo: initialData.jobNo, amount: "" }];
    return [emptyAllocation()];
  });
  // Not every bill has VAT (many small/non-VAT-registered vendors don't
  // charge it) — checked by default since that's the common case, but a
  // biller with no VAT needs to be able to clear it back to 0 instead of
  // having it force-extracted from the total.
  const [hasVat, setHasVat] = useState(() => (initialData ? initialData.vatAmount > 0 : true));
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  const billerRef = useRef<HTMLInputElement>(null);
  const categoryRef = useRef<HTMLInputElement>(null);

  // The amount is the cash that actually leaves the fund, i.e. after any
  // withholding tax was deducted: amount = preVat + VAT − WHT. VAT (7%) and
  // WHT (rate) both apply to the pre-VAT price, matching standard Thai
  // withholding-tax practice. เติมเงิน has no tax breakdown at all.
  const whtRateNum = type === "expense" ? Number(whtRatePercent) || 0 : 0;
  const whtFraction = whtRateNum / 100;
  const fromPreVat = type === "expense" && source === "preVat";
  let amountNum: number;
  let preVatAmount: number;
  let vatAmount: number;
  let whtAmount: number;
  if (type === "topup") {
    amountNum = Number(amount) || 0;
    preVatAmount = vatAmount = whtAmount = 0;
  } else if (fromPreVat) {
    preVatAmount = round2(Number(preVatInput) || 0);
    vatAmount = hasVat ? round2(preVatAmount * 0.07) : 0;
    whtAmount = round2(preVatAmount * whtFraction);
    amountNum = round2(preVatAmount + vatAmount - whtAmount);
  } else {
    amountNum = Number(amount) || 0;
    preVatAmount = amountNum > 0 ? round2(amountNum / ((hasVat ? 1.07 : 1) - whtFraction)) : 0;
    whtAmount = round2(preVatAmount * whtFraction);
    vatAmount = hasVat && amountNum > 0 ? round2(amountNum - preVatAmount + whtAmount) : 0;
  }

  // One JOB with no amount means "the whole entry" (the common case); with
  // several, every share is entered and together they must equal the amount.
  const filledAllocations = allocations.filter((a) => a.jobNo);
  const allocatedTotal =
    filledAllocations.length === 1 && !Number(filledAllocations[0].amount)
      ? amountNum
      : filledAllocations.reduce((sum, a) => sum + (Number(a.amount) || 0), 0);
  const allocationDiff = round2(amountNum - allocatedTotal);
  function updateAllocation(key: number, patch: Partial<AllocationDraft>) {
    setAllocations((prev) => prev.map((a) => (a.key === key ? { ...a, ...patch } : a)));
  }
  function removeAllocation(key: number) {
    setAllocations((prev) => {
      const next = prev.filter((a) => a.key !== key);
      return next.length > 0 ? next : [emptyAllocation()];
    });
  }

  // Carries the amount currently on screen across a type switch — a
  // pre-VAT-driven ใช้จ่าย amount only exists as a computed value, so it has
  // to be copied into the plain amount state before the field it came from
  // disappears (เติมเงิน has no pre-VAT field).
  function chooseType(next: PettyCashTransactionType) {
    if (next === type) return;
    setAmount(amountNum ? String(amountNum) : "");
    setSource("amount");
    setType(next);
  }

  // Text actually typed before (most relevant to this business) leads,
  // followed by the generic fixed suggestions — deduplicated so a phrase
  // that happens to match both doesn't show twice.
  const descriptionChips = Array.from(
    new Set([...(recentDescriptions?.[type] ?? []), ...DESCRIPTION_SUGGESTIONS[type]]),
  );

  // The suggestions are a list under the box that opens while typing and
  // narrows to what matches, instead of a wall of buttons that is always there.
  const [descriptionOpen, setDescriptionOpen] = useState(false);
  const [descriptionQuery, setDescriptionQuery] = useState(initialData?.description ?? "");
  const SUGGESTIONS_SHOWN = 8;
  const descriptionMatches = descriptionChips.filter((s) => {
    const q = descriptionQuery.trim().toLowerCase();
    return s.toLowerCase() !== q && (q === "" || s.toLowerCase().includes(q));
  });

  function fillDescription(text: string) {
    if (descriptionRef.current) {
      descriptionRef.current.value = text;
      descriptionRef.current.focus();
    }
    setDescriptionQuery(text);
    setDescriptionOpen(false);
  }

  function fillBiller(text: string) {
    if (billerRef.current) {
      billerRef.current.value = text;
      billerRef.current.focus();
    }
  }

  function fillCategory(text: string) {
    if (categoryRef.current) {
      categoryRef.current.value = text;
      categoryRef.current.focus();
    }
  }
  const [state, formAction, pending] = useActionState(async (_prev: typeof initialState, formData: FormData) => {
    const result =
      mode === "edit" && transactionId
        ? await updatePettyCashTransaction(transactionId, formData)
        : await createPettyCashTransaction(formData);
    if (!result.error) {
      router.push("/dashboard/expenses/petty-cash");
    }
    return result;
  }, initialState);

  return (
    <form action={formAction} className="max-w-xl space-y-4" noValidate>
      {state.error && <p className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{state.error}</p>}

      {mode === "edit" && initialData && (
        <div className="space-y-2">
          <Label htmlFor="doc_no">เลขที่เอกสาร</Label>
          <Input id="doc_no" name="doc_no" defaultValue={initialData.docNo} required />
          <p className="text-xs text-muted-foreground">แก้เลขที่ได้ — ห้ามซ้ำกับรายการอื่น</p>
        </div>
      )}

      <div className="space-y-2">
        <Label>ประเภทรายการ</Label>
        <input type="hidden" name="transaction_type" value={type} />
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => chooseType("topup")}
            className={cn(
              "flex-1 rounded-md border px-3 py-2 text-sm font-medium",
              type === "topup" ? "border-green-500 bg-green-500/10 text-green-700 dark:text-green-400" : "text-muted-foreground",
            )}
          >
            เติมเงิน
          </button>
          <button
            type="button"
            onClick={() => chooseType("expense")}
            className={cn(
              "flex-1 rounded-md border px-3 py-2 text-sm font-medium",
              type === "expense" ? "border-destructive bg-destructive/10 text-destructive" : "text-muted-foreground",
            )}
          >
            ใช้จ่าย
          </button>
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor="transaction_date">วันที่บิล</Label>
        <DateInput
          id="transaction_date"
          name="transaction_date"
          defaultValue={initialData?.transactionDate ?? new Date().toISOString().slice(0, 10)}
          required
        />
      </div>

      <div className="space-y-2">
        <Label htmlFor="amount">จำนวนเงิน (รวมสุทธิ)</Label>
        <NumberInput
          id="amount"
          name="amount"
          min={0}
          step={0.01}
          value={fromPreVat ? (amountNum ? amountNum.toFixed(2) : "") : amount}
          onChange={(v) => {
            setSource("amount");
            setAmount(v);
          }}
          required
        />
        {type === "expense" && (
          <p className="text-xs text-muted-foreground">
            ยอดที่จ่ายจริง = ราคาก่อนภาษี + VAT − ภาษีหัก ณ ที่จ่าย — กรอกที่ช่อง &quot;ราคาก่อนภาษีมูลค่าเพิ่ม&quot; ด้านล่าง แล้วระบบคำนวณช่องนี้ให้อัตโนมัติ
          </p>
        )}
      </div>

      <div className="space-y-2">
        <Label htmlFor="description">รายการ</Label>
        <div className="relative">
          <Textarea
            id="description"
            name="description"
            ref={descriptionRef}
            defaultValue={initialData?.description}
            placeholder="เช่น ซื้ออุปกรณ์สำนักงาน — พิมพ์เพื่อดูรายการที่เคยใช้"
            autoComplete="off"
            onFocus={(e) => {
              setDescriptionQuery(e.currentTarget.value);
              setDescriptionOpen(true);
            }}
            onChange={(e) => {
              setDescriptionQuery(e.currentTarget.value);
              setDescriptionOpen(true);
            }}
            onBlur={() => setDescriptionOpen(false)}
            required
          />
          {descriptionOpen && descriptionMatches.length > 0 && (
            // onMouseDown keeps the box focused, so the click lands before it closes.
            <ul
              className="absolute z-20 mt-1 max-h-60 w-full overflow-y-auto rounded-md border bg-popover p-1 text-sm shadow-md"
              onMouseDown={(e) => e.preventDefault()}
            >
              {descriptionMatches.slice(0, SUGGESTIONS_SHOWN).map((suggestion) => (
                <li key={suggestion}>
                  <button
                    type="button"
                    onClick={() => fillDescription(suggestion)}
                    className="w-full rounded px-2 py-1.5 text-left hover:bg-accent hover:text-accent-foreground"
                  >
                    {suggestion}
                  </button>
                </li>
              ))}
              {descriptionMatches.length > SUGGESTIONS_SHOWN && (
                <li className="px-2 py-1 text-xs text-muted-foreground">
                  พิมพ์เพิ่มเพื่อค้นหา — ยังมีอีก {descriptionMatches.length - SUGGESTIONS_SHOWN} รายการ
                </li>
              )}
            </ul>
          )}
        </div>
      </div>

      {type === "expense" && (
        <div className="space-y-4 rounded-lg border p-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="biller_name">ผู้เบิก</Label>
              <Input
                id="biller_name"
                name="biller_name"
                ref={billerRef}
                defaultValue={initialData?.billerName ?? undefined}
                placeholder="ผู้เบิก/ผู้ซื้อของ"
              />
              {recentBillers.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {recentBillers.map((name) => (
                    <button
                      key={name}
                      type="button"
                      onClick={() => fillBiller(name)}
                      className="rounded-full border px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                    >
                      {name}
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* One expense can cover several JOBs: each row is that JOB's share of the
              amount, and each JOB's cost report counts only its own share. The
              entry's total, balance and WHT are unaffected. */}
          <div className="space-y-3 rounded-lg border p-4">
            <div className="flex items-center justify-between gap-2">
              <div>
                <p className="text-sm font-semibold">ต้นทุนตามเลขที่ Job</p>
                <p className="text-xs text-muted-foreground">
                  ใส่ Job เดียวโดยไม่กรอกยอด = ทั้งรายการเป็นต้นทุนของ Job นั้น หรือแบ่งหลาย Job ได้โดยยอดรวมต้องเท่ากับจำนวนเงินด้านบน
                </p>
              </div>
              <Button type="button" variant="outline" size="sm" onClick={() => setAllocations((prev) => [...prev, emptyAllocation()])}>
                <Plus className="h-3.5 w-3.5" />
                เพิ่ม Job
              </Button>
            </div>
            <div className="space-y-2">
              {allocations.map((a, index) => (
                <div key={a.key} className="grid grid-cols-[2fr_1fr_auto] items-center gap-2">
                  <input type="hidden" name="alloc_job_no" value={a.jobNo} />
                  <JobNoSelect
                    id={`alloc_job_${a.key}`}
                    value={a.jobNo}
                    onChange={(v) => updateAllocation(a.key, { jobNo: v })}
                    jobNos={jobNoSuggestions}
                  />
                  <NumberInput
                    name="alloc_amount"
                    min={0}
                    step={0.01}
                    placeholder={allocations.length === 1 ? "ทั้งรายการ" : "ยอดของ Job นี้"}
                    value={a.amount}
                    onChange={(v) => updateAllocation(a.key, { amount: v })}
                    aria-label={`ยอดของ Job แถวที่ ${index + 1}`}
                  />
                  <Button type="button" variant="outline" size="icon-sm" onClick={() => removeAllocation(a.key)}>
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))}
            </div>
            {filledAllocations.length > 0 && (
              <p className="text-sm text-muted-foreground">
                แบ่งแล้ว {formatTHB(allocatedTotal)} จาก {formatTHB(amountNum)}
                {allocationDiff !== 0 && (
                  <span className="text-destructive">
                    {allocationDiff > 0 ? ` — ยังเหลือ ${formatTHB(allocationDiff)}` : ` — เกินมา ${formatTHB(-allocationDiff)}`}
                  </span>
                )}
              </p>
            )}
          </div>

          <div className="space-y-2">
            <Label htmlFor="cost_bucket">ประเภทต้นทุน (ใช้เมื่อผูก Job)</Label>
            <select
              id="cost_bucket"
              name="cost_bucket"
              defaultValue={initialData?.costBucket ?? ""}
              className="h-9 w-full rounded-md border bg-background px-3 text-sm"
            >
              <option value="">ตามหมวดหมู่ (อัตโนมัติ)</option>
              {VOUCHER_COST_BUCKETS.map((b) => (
                <option key={b} value={b}>
                  {costBucketOptionLabel(b)}
                </option>
              ))}
            </select>
            <p className="text-xs text-muted-foreground">ช่องต้นทุนที่ยอดนี้ไปลงใน Project Sales</p>
          </div>

          <div className="space-y-2">
            <Label htmlFor="category">หมวดหมู่</Label>
            <Input
              id="category"
              name="category"
              ref={categoryRef}
              defaultValue={initialData?.category ?? undefined}
              placeholder="เลือกหรือพิมพ์หมวดหมู่ใหม่"
            />
            <div className="flex flex-wrap gap-1.5">
              {categorySuggestions.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => fillCategory(c)}
                  className="rounded-full border px-2.5 py-1 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground"
                >
                  {c}
                </button>
              ))}
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-2">
              {/* The base VAT and WHT are computed on, and what the printed
                  ใบหัก ณ ที่จ่าย shows as the amount paid. Typing here works
                  out the net amount above; typing the net amount instead
                  works this back out. */}
              <Label htmlFor="pre_vat_amount">ราคาก่อนภาษีมูลค่าเพิ่ม</Label>
              <NumberInput
                id="pre_vat_amount"
                name="pre_vat_amount"
                min={0}
                step={0.01}
                value={fromPreVat ? preVatInput : preVatAmount ? preVatAmount.toFixed(2) : ""}
                onChange={(v) => {
                  setSource("preVat");
                  setPreVatInput(v);
                }}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="vat_amount">ภาษีซื้อ</Label>
              <NumberInput
                id="vat_amount"
                name="vat_amount"
                value={vatAmount ? vatAmount.toFixed(2) : ""}
                readOnly
              />
              <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={hasVat}
                  onChange={(e) => setHasVat(e.target.checked)}
                />
                บิลนี้มีภาษีมูลค่าเพิ่ม (คำนวณ VAT 7% อัตโนมัติ)
              </label>
            </div>
            <div className="space-y-2">
              <Label htmlFor="wht_rate">อัตราภาษีหัก ณ ที่จ่าย</Label>
              <input type="hidden" name="wht_rate" value={whtRatePercent} />
              <Select value={whtRatePercent} onValueChange={(v) => setWhtRatePercent(v ?? "0")} items={WHT_RATE_OPTIONS}>
                <SelectTrigger id="wht_rate" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {WHT_RATE_OPTIONS.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Label htmlFor="wht_amount">ภาษีหัก ณ ที่จ่าย</Label>
              <NumberInput
                id="wht_amount"
                name="wht_amount"
                value={whtAmount ? whtAmount.toFixed(2) : ""}
                readOnly
              />
            </div>
          </div>

          {whtAmount > 0 && (
            <div className="space-y-3 border-t pt-3">
              <p className="text-sm font-semibold">สำหรับพิมพ์ใบหัก ณ ที่จ่าย</p>
              <div className="space-y-2">
                <Label htmlFor="wht_cert_no">เลขที่ใบหัก ณ ที่จ่าย</Label>
                {/* Same auto-fill-once-then-editable convention as Payment
                    Voucher's own cert-no field — see payment-voucher-form.tsx. */}
                <Input id="wht_cert_no" name="wht_cert_no" defaultValue={initialData?.whtCertNo ?? undefined} />
                {!initialData?.whtCertNo && (
                  <p className="text-xs text-muted-foreground">
                    เว้นว่างไว้ได้ — ระบบจะรันเลขที่ให้อัตโนมัติเมื่อบันทึก
                  </p>
                )}
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <Label htmlFor="wht_form_type">ประเภทแบบ</Label>
                  <input type="hidden" name="wht_form_type" value={whtFormType} />
                  <Select value={whtFormType} onValueChange={(v) => setWhtFormType(v ?? "")} items={WHT_FORM_OPTIONS}>
                    <SelectTrigger id="wht_form_type" className="w-full">
                      <SelectValue placeholder="— ไม่ระบุ —" />
                    </SelectTrigger>
                    <SelectContent>
                      {WHT_FORM_OPTIONS.map((opt) => (
                        <SelectItem key={opt.value} value={opt.value}>
                          {opt.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="payee_tax_id">เลขประจำตัวผู้เสียภาษีของผู้รับเงิน</Label>
                  <Input id="payee_tax_id" name="payee_tax_id" defaultValue={initialData?.payeeTaxId ?? undefined} />
                </div>
              </div>
              <div className="space-y-2">
                <Label htmlFor="income_type">ประเภทเงินได้ (สำหรับใบหัก ณ ที่จ่าย)</Label>
                <input type="hidden" name="income_type" value={incomeType} />
                <Select value={incomeType} onValueChange={(v) => setIncomeType(v ?? "5")} items={WHT_INCOME_TYPE_OPTIONS}>
                  <SelectTrigger id="income_type" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {WHT_INCOME_TYPE_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="payee_address">ที่อยู่ผู้รับเงิน (สำหรับใบหัก ณ ที่จ่าย)</Label>
                <Textarea id="payee_address" name="payee_address" defaultValue={initialData?.payeeAddress ?? undefined} />
              </div>
            </div>
          )}
        </div>
      )}

      <div className="flex gap-2">
        <Button type="submit" disabled={pending}>
          {pending ? "กำลังบันทึก..." : "บันทึก"}
        </Button>
        <Button type="button" variant="outline" onClick={() => router.back()} disabled={pending}>
          ยกเลิก
        </Button>
      </div>
    </form>
  );
}
