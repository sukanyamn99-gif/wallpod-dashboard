"use client";

import { useActionState, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Plus, Trash2, ImagePlus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { NumberInput } from "@/components/ui/number-input";
import { DateInput } from "@/components/ui/date-input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { CustomerAutocomplete } from "@/components/dashboard/customer-autocomplete";
import { PaymentTermLabelAutocomplete } from "@/components/dashboard/payment-term-label-autocomplete";
import { SizeAutocomplete } from "@/components/dashboard/size-autocomplete";
import { formatTHB } from "@/lib/format";
import { resizeImageToBlob } from "@/lib/image-resize";
import { paymentTermAmount } from "@/lib/payment-term-amount";
import { createQuotation, updateQuotation } from "./actions";
import type {
  Customer,
  QuotationDetail,
  QuotationNoteTone,
  QuotationPrintNote,
  QuotationPrintTemplate,
  QuotationType,
  SalesRep,
} from "@/lib/types";
import type { QuotationItemFieldSuggestions } from "@/lib/data/quotations";

const NONE_VALUE = "__none__";

const NOTE_TONE_ITEMS: { value: QuotationNoteTone; label: string }[] = [
  { value: "normal", label: "ปกติ" },
  { value: "red", label: "สีแดง (ตัวหนา)" },
  { value: "amber", label: "สีส้ม (ตัวหนา)" },
];

interface NoteRow extends QuotationPrintNote {
  key: number;
}

const QUOTATION_TYPE_ITEMS: { value: QuotationType; label: string }[] = [
  { value: "ค่าของ", label: "ค่าของ" },
  { value: "ค่าติดตั้ง", label: "ค่าติดตั้ง" },
];

type ItemImage = { kind: "existing"; path: string; previewUrl: string } | { kind: "new"; blob: Blob; previewUrl: string };

interface ItemRow {
  key: number;
  productCode: string;
  productName: string;
  thickness: string;
  size: string;
  color: string;
  cuttingPattern: string;
  note: string;
  unitPrice: string;
  discountPercent: string;
  qty: string;
  unit: string;
  image: ItemImage | null;
}

interface PaymentTermRow {
  key: number;
  label: string;
  percent: string;
  // Keyed in by hand: amount is what was typed and percent is worked out from
  // it. Otherwise amount follows percent.
  amount: string;
  manual: boolean;
}

let nextKey = 1;

// A term keyed in as an amount shows its share of the total as a percentage.
function termPercentOf(amount: number, total: number): number {
  return total > 0 ? Math.round((amount / total) * 10000) / 100 : 0;
}

function itemsFromInitial(initialData?: QuotationDetail): ItemRow[] {
  if (!initialData || initialData.items.length === 0) {
    return [
      {
        key: nextKey++,
        productCode: "",
        productName: "",
        thickness: "",
        size: "",
        color: "",
        cuttingPattern: "",
        note: "",
        unitPrice: "",
        discountPercent: "0",
        qty: "1",
        unit: "Pcs.",
        image: null,
      },
    ];
  }
  return initialData.items.map((it) => ({
    key: nextKey++,
    productCode: it.productCode ?? "",
    productName: it.productName,
    thickness: it.thickness ?? "",
    size: it.size ?? "",
    color: it.color ?? "",
    cuttingPattern: it.cuttingPattern ?? "",
    note: it.note ?? "",
    unitPrice: String(it.unitPrice),
    discountPercent: String(it.discountPercent),
    qty: String(it.qty),
    unit: it.unit,
    image: it.imagePath ? { kind: "existing", path: it.imagePath, previewUrl: "" } : null,
  }));
}

function termsFromInitial(initialData?: QuotationDetail): PaymentTermRow[] {
  if (!initialData || initialData.paymentTerms.length === 0) return [];
  return initialData.paymentTerms.map((t) => ({
    key: nextKey++,
    label: t.label,
    percent: String(t.percent),
    amount: t.manual ? String(t.amount) : "",
    manual: !!t.manual,
  }));
}

function notesKey(notes: QuotationPrintNote[]): string {
  return JSON.stringify(notes.filter((n) => n.text.trim()).map((n) => ({ text: n.text.trim(), tone: n.tone })));
}

export function QuotationForm({
  salesReps,
  customers,
  mode = "create",
  quotationId,
  initialData,
  imageUrlsByItemId,
  itemFieldSuggestions,
  printTemplates,
}: {
  salesReps: SalesRep[];
  customers: Customer[];
  mode?: "create" | "edit";
  quotationId?: string;
  initialData?: QuotationDetail;
  imageUrlsByItemId?: Record<string, string>;
  itemFieldSuggestions?: QuotationItemFieldSuggestions;
  // The standard Remark lines per quotation type (Settings > Documents), used
  // as the starting point of this quotation's own editable copy.
  printTemplates?: Record<QuotationType, QuotationPrintTemplate>;
}) {
  const templateNotesOf = (type: QuotationType): QuotationPrintNote[] => printTemplates?.[type]?.notes ?? [];
  const suggestions = itemFieldSuggestions ?? { productNames: [], thicknesses: [], sizes: [], colors: [], cuttingPatterns: [] };
  const router = useRouter();
  const [, startTransition] = useTransition();

  // Only editable on an existing quotation; a new one gets the next number.
  const [docNo, setDocNo] = useState(initialData?.docNo ?? "");
  const [quoteDate, setQuoteDate] = useState(initialData?.quoteDate ?? new Date().toISOString().slice(0, 10));
  const [deliveryDate, setDeliveryDate] = useState(initialData?.deliveryDate ?? "");
  const [projectName, setProjectName] = useState(initialData?.projectName ?? "");
  const [attn, setAttn] = useState(initialData?.attn ?? "");
  const [customerName, setCustomerName] = useState(initialData?.customerName ?? "");
  const [customerAddress, setCustomerAddress] = useState(initialData?.customerAddress ?? "");
  const [customerTel, setCustomerTel] = useState(initialData?.customerTel ?? "");
  const [customerTaxId, setCustomerTaxId] = useState(initialData?.customerTaxId ?? "");
  const [jobNumber, setJobNumber] = useState(initialData?.jobNumber ?? "");
  const [poNumber, setPoNumber] = useState(initialData?.poNumber ?? "");
  const [priceValidity, setPriceValidity] = useState(initialData?.priceValidity ?? "");
  const [remark, setRemark] = useState(initialData?.remark ?? "");
  const [extraDiscountAmount, setExtraDiscountAmount] = useState(
    initialData?.extraDiscountAmount ? String(initialData.extraDiscountAmount) : "",
  );
  const [salesRepId, setSalesRepId] = useState(initialData?.salesRepId ?? "");
  const [quotationType, setQuotationType] = useState<QuotationType>(initialData?.quotationType ?? "ค่าของ");

  // The standard Remark lines printed under the items. They start from this
  // quotation's saved copy, or from its type's template, and can be edited
  // freely for this document only.
  const [notes, setNotes] = useState<NoteRow[]>(() =>
    (initialData?.printNotes ?? templateNotesOf(initialData?.quotationType ?? "ค่าของ")).map((n) => ({
      ...n,
      key: nextKey++,
    })),
  );
  const notesAreCustom = notesKey(notes) !== notesKey(templateNotesOf(quotationType));

  function addNote() {
    setNotes((prev) => [...prev, { key: nextKey++, text: "", tone: "normal" }]);
  }
  function updateNote(key: number, patch: Partial<NoteRow>) {
    setNotes((prev) => prev.map((n) => (n.key === key ? { ...n, ...patch } : n)));
  }
  function removeNote(key: number) {
    setNotes((prev) => prev.filter((n) => n.key !== key));
  }
  function resetNotes(type: QuotationType) {
    setNotes(templateNotesOf(type).map((n) => ({ ...n, key: nextKey++ })));
  }
  // Switching ค่าของ/ค่าติดตั้ง swaps in the other type's standard lines, unless
  // the lines were already edited for this document — those are kept.
  function handleQuotationTypeChange(next: QuotationType) {
    if (!notesAreCustom) resetNotes(next);
    setQuotationType(next);
  }

  const [items, setItems] = useState<ItemRow[]>(() => itemsFromInitial(initialData));
  const [terms, setTerms] = useState<PaymentTermRow[]>(() => termsFromInitial(initialData));

  // Picking an existing customer from the autocomplete fills in whatever
  // contact details are already on file for them — only fields the customer
  // record actually has a value for, so this never blanks out something the
  // user already typed. Everything stays editable afterward.
  function handleCustomerSelect(customer: Customer) {
    if (customer.contactPerson) setAttn(customer.contactPerson);
    if (customer.address) setCustomerAddress(customer.address);
    if (customer.phone) setCustomerTel(customer.phone);
    if (customer.taxId) setCustomerTaxId(customer.taxId);
  }

  const salesRepItems = [
    { value: NONE_VALUE, label: "— ไม่ระบุ —" },
    ...salesReps.map((r) => ({ value: r.id, label: r.name })),
  ];

  function addItem() {
    setItems((prev) => [
      ...prev,
      {
        key: nextKey++,
        productCode: "",
        productName: "",
        thickness: "",
        size: "",
        color: "",
        cuttingPattern: "",
        note: "",
        unitPrice: "",
        discountPercent: "0",
        qty: "1",
        unit: "Pcs.",
        image: null,
      },
    ]);
  }

  function removeItem(key: number) {
    setItems((prev) => {
      const target = prev.find((it) => it.key === key);
      if (target?.image?.kind === "new") URL.revokeObjectURL(target.image.previewUrl);
      return prev.filter((it) => it.key !== key);
    });
  }

  function updateItem(key: number, patch: Partial<ItemRow>) {
    setItems((prev) => prev.map((it) => (it.key === key ? { ...it, ...patch } : it)));
  }

  async function handleImageSelect(key: number, file: File) {
    // Item photos only ever render as small thumbnails (64-80px on screen,
    // ~64px on the printed quote), so 800x800 was needlessly large for what
    // gets stored — 400x400 at a lower quality cuts file size noticeably
    // while still looking sharp at the sizes this actually displays.
    // Large enough that the thin lines and dimension figures of a drawing stay
    // readable when printed.
    const blob = await resizeImageToBlob(file, 1000, 1000, 0.9);
    const item = items.find((it) => it.key === key);
    if (item?.image) URL.revokeObjectURL(item.image.previewUrl);
    updateItem(key, { image: { kind: "new", blob, previewUrl: URL.createObjectURL(blob) } });
  }

  function removeItemImage(key: number) {
    const item = items.find((it) => it.key === key);
    if (item?.image?.kind === "new") URL.revokeObjectURL(item.image.previewUrl);
    updateItem(key, { image: null });
  }

  function addTerm() {
    setTerms((prev) => [...prev, { key: nextKey++, label: "", percent: "", amount: "", manual: false }]);
  }
  function removeTerm(key: number) {
    setTerms((prev) => prev.filter((t) => t.key !== key));
  }
  function updateTerm(key: number, patch: Partial<PaymentTermRow>) {
    setTerms((prev) => prev.map((t) => (t.key === key ? { ...t, ...patch } : t)));
  }

  const computedItems = useMemo(
    () =>
      items.map((it) => {
        const unitPrice = Number(it.unitPrice) || 0;
        const discountPercent = Number(it.discountPercent) || 0;
        const qty = Number(it.qty) || 0;
        const netPrice = Math.round(unitPrice * (1 - discountPercent / 100) * 100) / 100;
        const totalPrice = Math.round(netPrice * qty * 100) / 100;
        return { ...it, netPrice, totalPrice };
      }),
    [items],
  );

  const rawPreVat = computedItems.reduce((sum, it) => sum + it.totalPrice, 0);
  const extraDiscountValue = Number(extraDiscountAmount) || 0;
  const preVat = Math.max(0, Math.round((rawPreVat - extraDiscountValue) * 100) / 100);
  const vat = Math.round(preVat * 0.07 * 100) / 100;
  const grandTotal = Math.round((preVat + vat) * 100) / 100;

  const initialState = { error: null as string | null };
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- required positionally by useActionState's action signature; values come from React state instead, not the native FormData
  const [state, formAction, pending] = useActionState(async (_prev: typeof initialState, _formData: FormData) => {
    if (!projectName.trim()) return { error: "กรุณากรอกชื่อโครงการ" };
    if (!customerName.trim()) return { error: "กรุณากรอกชื่อลูกค้า" };
    if (computedItems.every((it) => !it.productName.trim())) {
      return { error: "กรุณาเพิ่มรายการสินค้าอย่างน้อย 1 รายการ" };
    }

    const fd = new FormData();
    if (mode === "edit") fd.set("doc_no", docNo);
    fd.set("quote_date", quoteDate);
    fd.set("project_name", projectName);
    fd.set("attn", attn);
    fd.set("customer_name", customerName);
    fd.set("customer_address", customerAddress);
    fd.set("customer_tel", customerTel);
    fd.set("customer_tax_id", customerTaxId);
    fd.set("job_number", jobNumber);
    fd.set("po_number", poNumber);
    fd.set("delivery_date", deliveryDate);
    fd.set("price_validity", priceValidity);
    fd.set("remark", remark);
    // Left empty while the lines still match the template, so later edits to
    // the template keep reaching this quotation.
    fd.set(
      "print_notes_json",
      notesAreCustom ? JSON.stringify(notes.filter((n) => n.text.trim()).map((n) => ({ text: n.text.trim(), tone: n.tone }))) : "",
    );
    fd.set("extra_discount_amount", extraDiscountAmount || "0");
    fd.set("sales_rep_id", salesRepId === NONE_VALUE ? "" : salesRepId);
    fd.set("quotation_type", quotationType);

    for (const it of computedItems) {
      if (!it.productName.trim()) continue;
      fd.append("item_product_code", it.productCode);
      fd.append("item_product_name", it.productName);
      fd.append("item_thickness", it.thickness);
      fd.append("item_size", it.size);
      fd.append("item_color", it.color);
      fd.append("item_cutting_pattern", it.cuttingPattern);
      fd.append("item_note", it.note);
      fd.append("item_unit_price", it.unitPrice || "0");
      fd.append("item_discount_percent", it.discountPercent || "0");
      fd.append("item_qty", it.qty || "1");
      fd.append("item_unit", it.unit || "Pcs.");
      if (it.image?.kind === "new") {
        fd.append("item_image", it.image.blob, "item.jpg");
        fd.append("item_existing_image_path", "");
        fd.append("item_remove_image", "false");
      } else if (it.image?.kind === "existing") {
        fd.append("item_image", new Blob());
        fd.append("item_existing_image_path", it.image.path);
        fd.append("item_remove_image", "false");
      } else {
        fd.append("item_image", new Blob());
        fd.append("item_existing_image_path", "");
        fd.append("item_remove_image", "true");
      }
    }

    for (const t of terms) {
      const manualAmount = Number(t.amount) || 0;
      if (!t.label.trim() || !(t.manual ? manualAmount > 0 : Number(t.percent) > 0)) continue;
      fd.append("term_label", t.label);
      fd.append("term_percent", t.manual ? String(termPercentOf(manualAmount, grandTotal)) : t.percent);
      fd.append("term_amount", t.manual ? String(manualAmount) : "");
      fd.append("term_manual", String(t.manual));
    }

    const result = mode === "edit" && quotationId ? await updateQuotation(quotationId, fd) : await createQuotation(fd);
    if (!result.error) {
      router.push(mode === "edit" && quotationId ? `/dashboard/quotations/view/${quotationId}` : "/dashboard/quotations");
    }
    return result;
  }, initialState);

  return (
    <form
      action={(fd) => startTransition(() => formAction(fd))}
      className="space-y-6"
    >
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {mode === "edit" && (
          <div className="space-y-2 sm:col-span-2 lg:col-span-3">
            <Label htmlFor="doc_no">เลขที่ใบเสนอราคา *</Label>
            <Input id="doc_no" value={docNo} onChange={(e) => setDocNo(e.target.value)} className="sm:max-w-xs" required />
          </div>
        )}
        <div className="space-y-2">
          <Label>วันที่</Label>
          <DateInput value={quoteDate} onChange={setQuoteDate} />
        </div>
        <div className="space-y-2 sm:col-span-2">
          <Label>ชื่อโครงการ *</Label>
          <Input value={projectName} onChange={(e) => setProjectName(e.target.value)} required />
        </div>

        <div className="space-y-2">
          <Label>Attn / ผู้ติดต่อ</Label>
          <Input value={attn} onChange={(e) => setAttn(e.target.value)} />
        </div>
        <div className="space-y-2 sm:col-span-2">
          <Label>ชื่อลูกค้า/บริษัท *</Label>
          <CustomerAutocomplete
            name="_customer_name_display"
            value={customerName}
            onChange={setCustomerName}
            onSelect={handleCustomerSelect}
            customers={customers}
            required
          />
        </div>

        <div className="space-y-2 sm:col-span-2">
          <Label>ที่อยู่ลูกค้า</Label>
          <Input value={customerAddress} onChange={(e) => setCustomerAddress(e.target.value)} />
        </div>
        <div className="space-y-2">
          <Label>เบอร์โทร</Label>
          <Input value={customerTel} onChange={(e) => setCustomerTel(e.target.value)} />
        </div>

        <div className="space-y-2">
          <Label>เลขที่ผู้เสียภาษี</Label>
          <Input value={customerTaxId} onChange={(e) => setCustomerTaxId(e.target.value)} />
        </div>
        <div className="space-y-2">
          <Label>JOB Number</Label>
          <Input value={jobNumber} onChange={(e) => setJobNumber(e.target.value)} />
        </div>
        <div className="space-y-2">
          <Label>PO. Number</Label>
          <Input value={poNumber} onChange={(e) => setPoNumber(e.target.value)} />
        </div>

        <div className="space-y-2">
          <Label>วันที่ส่งของ</Label>
          <DateInput value={deliveryDate || null} onChange={setDeliveryDate} />
        </div>
        <div className="space-y-2">
          <Label>พนักงานขาย</Label>
          <Select value={salesRepId || NONE_VALUE} onValueChange={(v) => setSalesRepId((v as string) ?? NONE_VALUE)} items={salesRepItems}>
            <SelectTrigger className="w-full">
              <SelectValue />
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
        <div className="space-y-2">
          <Label>กำหนดยืนราคา</Label>
          <Input value={priceValidity} onChange={(e) => setPriceValidity(e.target.value)} placeholder="เช่น 30 วัน" />
        </div>
        <div className="space-y-2">
          <Label>ประเภทใบเสนอราคา</Label>
          <Select value={quotationType} onValueChange={(v) => handleQuotationTypeChange(v as QuotationType)} items={QUOTATION_TYPE_ITEMS}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {QUOTATION_TYPE_ITEMS.map((item) => (
                <SelectItem key={item.value} value={item.value}>
                  {item.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <div className="space-y-3 rounded-lg border p-4">
        <div className="flex items-center justify-between">
          <Label className="text-base">รายการสินค้า</Label>
          <Button type="button" size="sm" variant="outline" onClick={addItem}>
            <Plus className="h-4 w-4" /> เพิ่มรายการ
          </Button>
        </div>

        {computedItems.map((it) => (
          <div key={it.key} className="grid gap-3 rounded-md border p-3 sm:grid-cols-[100px_1fr] lg:grid-cols-[100px_1.5fr_repeat(4,110px)_36px]">
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">รูปภาพ</Label>
              {it.image ? (
                <div className="relative h-20 w-20">
                  {/* eslint-disable-next-line @next/next/no-img-element -- local blob or private signed URL preview, not an optimizable remote asset */}
                  <img src={it.image.kind === "existing" ? imageUrlsByItemId?.[it.image.path] ?? "" : it.image.previewUrl} alt="" className="h-20 w-20 rounded border bg-white object-contain" />
                  <button type="button" onClick={() => removeItemImage(it.key)} className="absolute -right-1.5 -top-1.5 rounded-full bg-destructive p-0.5 text-destructive-foreground">
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ) : (
                <label
                  tabIndex={0}
                  title="คลิกเพื่อเลือกไฟล์ หรือคลิกแล้ววางรูป (Ctrl+V) เช่น รูปที่แคปหน้าจอมา"
                  className="flex h-20 w-20 cursor-pointer flex-col items-center justify-center gap-1 rounded border border-dashed text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                  onPaste={(e) => {
                    const item = Array.from(e.clipboardData.items).find((it) => it.type.startsWith("image/"));
                    const file = item?.getAsFile();
                    if (file) {
                      e.preventDefault();
                      handleImageSelect(it.key, file);
                    }
                  }}
                >
                  <ImagePlus className="h-5 w-5" />
                  <span className="text-[10px]">เพิ่มรูป</span>
                  <span className="text-[9px] leading-none">หรือวาง (Ctrl+V)</span>
                  <input
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) handleImageSelect(it.key, file);
                      e.target.value = "";
                    }}
                  />
                </label>
              )}
            </div>

            <div className="space-y-2 sm:col-span-1 lg:col-span-1">
              <Input placeholder="รหัสสินค้า" value={it.productCode} onChange={(e) => updateItem(it.key, { productCode: e.target.value })} />
              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <Label className="text-[10px] text-muted-foreground">Product Name</Label>
                  <SizeAutocomplete
                    name={`item_product_name_${it.key}`}
                    value={it.productName}
                    onChange={(v) => updateItem(it.key, { productName: v })}
                    suggestions={suggestions.productNames}
                    placeholder="ชื่อสินค้า"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[10px] text-muted-foreground">Thickness /หนา</Label>
                  <SizeAutocomplete
                    name={`item_thickness_${it.key}`}
                    value={it.thickness}
                    onChange={(v) => updateItem(it.key, { thickness: v })}
                    suggestions={suggestions.thicknesses}
                    placeholder="เช่น 9 mm."
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[10px] text-muted-foreground">Size /ขนาด</Label>
                  <SizeAutocomplete
                    name={`item_size_${it.key}`}
                    value={it.size}
                    onChange={(v) => updateItem(it.key, { size: v })}
                    suggestions={suggestions.sizes}
                    placeholder="เช่น 1200*2400 mm."
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[10px] text-muted-foreground">Color/สี</Label>
                  <SizeAutocomplete
                    name={`item_color_${it.key}`}
                    value={it.color}
                    onChange={(v) => updateItem(it.key, { color: v })}
                    suggestions={suggestions.colors}
                    placeholder="เช่น MARIGOLD"
                  />
                </div>
                <div className="space-y-1">
                  <Label className="text-[10px] text-muted-foreground">รูปแบบการตัด</Label>
                  <SizeAutocomplete
                    name={`item_cutting_pattern_${it.key}`}
                    value={it.cuttingPattern}
                    onChange={(v) => updateItem(it.key, { cuttingPattern: v })}
                    suggestions={suggestions.cuttingPatterns}
                    placeholder="เช่น ตัดตรง, ตัดเข้ามุม"
                  />
                </div>
              </div>
            </div>

            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">ราคาต่อหน่วย</Label>
              <NumberInput value={it.unitPrice} onChange={(v) => updateItem(it.key, { unitPrice: v })} min={0} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">ส่วนลด %</Label>
              <NumberInput value={it.discountPercent} onChange={(v) => updateItem(it.key, { discountPercent: v })} min={0} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">จำนวน</Label>
              <NumberInput value={it.qty} onChange={(v) => updateItem(it.key, { qty: v })} min={0} />
            </div>
            <div className="space-y-1">
              <Label className="text-xs text-muted-foreground">หน่วย</Label>
              <Input value={it.unit} onChange={(e) => updateItem(it.key, { unit: e.target.value })} />
            </div>

            <div className="flex items-end justify-end lg:col-span-1">
              <Button type="button" size="icon-sm" variant="ghost" onClick={() => removeItem(it.key)} disabled={items.length === 1}>
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>

            <div className="space-y-1 sm:col-span-2 lg:col-span-7">
              <Label className="text-[10px] text-muted-foreground">หมายเหตุ (เฉพาะรายการนี้)</Label>
              <Input
                placeholder="เช่น เงื่อนไขการติดตั้งเฉพาะรายการนี้"
                value={it.note}
                onChange={(e) => updateItem(it.key, { note: e.target.value })}
              />
            </div>

            <div className="text-xs text-muted-foreground sm:col-span-2 lg:col-span-7">
              ราคาหลังส่วนลด {formatTHB(it.netPrice)} × {it.qty || 0} = <span className="font-medium text-foreground">{formatTHB(it.totalPrice)}</span>
            </div>
          </div>
        ))}
      </div>

      <div className="space-y-3 rounded-lg border p-4">
        <div className="flex items-center justify-between">
          <Label className="text-base">เงื่อนไขการชำระเงิน</Label>
          <Button type="button" size="sm" variant="outline" onClick={addTerm}>
            <Plus className="h-4 w-4" /> เพิ่มงวด
          </Button>
        </div>
        {terms.length === 0 && <p className="text-sm text-muted-foreground">ยังไม่มีงวดการชำระเงิน</p>}
        {terms.map((t) => {
          const amount = t.manual ? Number(t.amount) || 0 : paymentTermAmount(grandTotal, Number(t.percent) || 0);
          const shownPercent = t.manual ? (amount > 0 ? String(termPercentOf(amount, grandTotal)) : "") : t.percent;
          return (
            <div key={t.key} className="flex flex-wrap items-center gap-2">
              <PaymentTermLabelAutocomplete
                placeholder="เช่น Deposit / มัดจำก่อนผลิต"
                value={t.label}
                onChange={(label) => updateTerm(t.key, { label })}
              />
              <div className="flex items-center gap-1">
                <NumberInput
                  value={shownPercent}
                  onChange={(v) => updateTerm(t.key, { percent: v, manual: false, amount: "" })}
                  min={0}
                  className="w-20"
                />
                <span className="text-sm text-muted-foreground">%</span>
              </div>
              <NumberInput
                value={t.manual ? t.amount : amount > 0 ? String(amount) : ""}
                onChange={(v) => updateTerm(t.key, { amount: v, manual: true })}
                min={0}
                step={0.01}
                placeholder="จำนวนเงิน"
                className="w-32 text-right"
              />
              <Button type="button" size="icon-sm" variant="ghost" onClick={() => removeTerm(t.key)}>
                <Trash2 className="h-4 w-4" />
              </Button>
            </div>
          );
        })}
      </div>

      <div className="space-y-3 rounded-lg border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <Label className="text-base">ข้อความมาตรฐาน (Remark ท้ายใบเสนอราคา)</Label>
            <p className="text-xs text-muted-foreground">
              {notesAreCustom
                ? "แก้ไขเฉพาะใบนี้แล้ว — ไม่ตามข้อความมาตรฐานในตั้งค่าเอกสาร"
                : "ตรงกับข้อความมาตรฐานของประเภทนี้ — แก้ไขได้เฉพาะใบนี้"}
            </p>
          </div>
          <div className="flex gap-2">
            {notesAreCustom && (
              <Button type="button" size="sm" variant="outline" onClick={() => resetNotes(quotationType)}>
                ใช้ข้อความมาตรฐาน
              </Button>
            )}
            <Button type="button" size="sm" variant="outline" onClick={addNote}>
              <Plus className="h-4 w-4" /> เพิ่มข้อความ
            </Button>
          </div>
        </div>
        {notes.length === 0 && <p className="text-sm text-muted-foreground">ไม่มีข้อความมาตรฐาน — ใบนี้จะไม่พิมพ์ข้อความส่วนนี้</p>}
        {notes.map((n) => (
          <div key={n.key} className="flex items-start gap-2">
            <Input
              value={n.text}
              onChange={(e) => updateNote(n.key, { text: e.target.value })}
              placeholder="ข้อความที่จะพิมพ์"
              className="flex-1"
            />
            <Select value={n.tone} onValueChange={(v) => updateNote(n.key, { tone: v as QuotationNoteTone })} items={NOTE_TONE_ITEMS}>
              <SelectTrigger className="w-44 shrink-0">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {NOTE_TONE_ITEMS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button type="button" size="icon-sm" variant="ghost" onClick={() => removeNote(n.key)}>
              <Trash2 className="h-4 w-4" />
            </Button>
          </div>
        ))}
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-2">
          <Label>หมายเหตุ</Label>
          <Textarea value={remark} onChange={(e) => setRemark(e.target.value)} rows={3} />
        </div>
        <div className="space-y-1 rounded-lg border p-4 text-sm">
          <div className="flex justify-between">
            <span className="text-muted-foreground">รวมเป็นเงิน</span>
            <span>{formatTHB(rawPreVat)}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <Label htmlFor="extra_discount_amount" className="text-muted-foreground font-normal">
              ส่วนลดพิเศษ (Extra Discount)
            </Label>
            <NumberInput
              id="extra_discount_amount"
              value={extraDiscountAmount}
              onChange={setExtraDiscountAmount}
              min={0}
              className="w-28 text-right"
            />
          </div>
          {extraDiscountValue > 0 && (
            <div className="flex justify-between">
              <span className="text-muted-foreground">ยอดหลังหักส่วนลด</span>
              <span>{formatTHB(preVat)}</span>
            </div>
          )}
          <div className="flex justify-between">
            <span className="text-muted-foreground">ภาษีมูลค่าเพิ่ม 7%</span>
            <span>{formatTHB(vat)}</span>
          </div>
          <div className="flex justify-between border-t pt-1 text-base font-semibold">
            <span>รวมทั้งสิ้น</span>
            <span>{formatTHB(grandTotal)}</span>
          </div>
        </div>
      </div>

      {state.error && <p className="text-sm text-destructive">{state.error}</p>}

      <div className="flex gap-2">
        <Button type="submit" disabled={pending}>
          {mode === "edit" ? "บันทึกการแก้ไข" : "บันทึกใบเสนอราคา"}
        </Button>
        <Button type="button" variant="outline" onClick={() => router.back()} disabled={pending}>
          ยกเลิก
        </Button>
      </div>
    </form>
  );
}
