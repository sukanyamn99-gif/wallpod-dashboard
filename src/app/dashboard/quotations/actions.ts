"use server";

import { revalidatePath } from "next/cache";
import { createClient, isSupabaseConfigured } from "@/lib/supabase/server";
import { getQuotationById } from "@/lib/data/quotations";
import { getNextJobNo } from "@/lib/data/reference";
import { logActivity } from "@/lib/activity-log";
import { moveJobDocumentsToCustomer } from "@/lib/move-job-documents-customer";
import { paymentTermAmount } from "@/lib/payment-term-amount";
import type { QuotationNoteTone, QuotationPaymentTerm, QuotationPrintNote, QuotationType } from "@/lib/types";

const QUOTATION_TYPES: QuotationType[] = ["ค่าของ", "ค่าติดตั้ง"];
const NOTE_TONES: QuotationNoteTone[] = ["normal", "red", "amber"];

const IMAGE_BUCKET = "quotation-item-images";

function num(v: FormDataEntryValue | null): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function str(v: FormDataEntryValue | null): string | null {
  const s = String(v ?? "").trim();
  return s === "" ? null : s;
}

// Extra Discount / ส่วนลดพิเศษ is applied before VAT, on top of each item's
// own ส่วนลด % — pre_vat ends up net of it, matching how it's already used
// as a WALLPOD Project Sales item amount when a quotation is converted.
function computeQuotationTotals(items: { totalPrice: number }[], extraDiscountAmount: number) {
  const rawPreVat = items.reduce((sum, it) => sum + it.totalPrice, 0);
  const preVat = Math.max(0, Math.round((rawPreVat - extraDiscountAmount) * 100) / 100);
  const vat = Math.round(preVat * 0.07 * 100) / 100;
  const grandTotal = Math.round((preVat + vat) * 100) / 100;
  return { preVat, vat, grandTotal };
}

async function generateDocNo(supabase: Awaited<ReturnType<typeof createClient>>): Promise<string> {
  const now = new Date();
  const yy = String(now.getFullYear() + 543 - 2500).padStart(2, "0");
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const prefix = `QT${yy}${mm}`;

  // Based on the highest existing sequence number, not a plain row count —
  // a deleted quotation leaves a gap, and count+1 would then collide with
  // a still-surviving higher-numbered row (hit in production for billing
  // documents' doc-no generator, which used the same flawed pattern).
  const { data, error } = await supabase.from("quotations").select("doc_no").like("doc_no", `${prefix}%`);
  if (error) throw error;

  let max = 0;
  for (const row of data ?? []) {
    const n = parseInt(row.doc_no.slice(prefix.length + 1), 10); // +1 skips the "-" separator
    if (Number.isFinite(n)) max = Math.max(max, n);
  }
  const seq = String(max + 1).padStart(3, "0");
  return `${prefix}-${seq}`;
}

type ParsedItem = {
  productCode: string | null;
  productName: string;
  thickness: string | null;
  size: string | null;
  color: string | null;
  cuttingPattern: string | null;
  note: string | null;
  unitPrice: number;
  discountPercent: number;
  qty: number;
  unit: string;
  netPrice: number;
  totalPrice: number;
  image: File | null;
  removeImage: boolean;
  existingImagePath: string | null;
};

function parseItems(formData: FormData): ParsedItem[] {
  const codes = formData.getAll("item_product_code");
  const productNames = formData.getAll("item_product_name");
  const thicknesses = formData.getAll("item_thickness");
  const sizes = formData.getAll("item_size");
  const colors = formData.getAll("item_color");
  const cuttingPatterns = formData.getAll("item_cutting_pattern");
  const notes = formData.getAll("item_note");
  const unitPrices = formData.getAll("item_unit_price");
  const discountPercents = formData.getAll("item_discount_percent");
  const qtys = formData.getAll("item_qty");
  const units = formData.getAll("item_unit");
  const images = formData.getAll("item_image");
  const removeImageFlags = formData.getAll("item_remove_image");
  const existingImagePaths = formData.getAll("item_existing_image_path");

  return productNames
    .map((productName, i) => {
      const unitPrice = num(unitPrices[i]);
      const discountPercent = num(discountPercents[i]);
      const qty = num(qtys[i]) || 1;
      const netPrice = Math.round(unitPrice * (1 - discountPercent / 100) * 100) / 100;
      const image = images[i];
      return {
        productCode: str(codes[i] ?? null),
        productName: String(productName ?? "").trim(),
        thickness: str(thicknesses[i] ?? null),
        size: str(sizes[i] ?? null),
        color: str(colors[i] ?? null),
        cuttingPattern: str(cuttingPatterns[i] ?? null),
        note: str(notes[i] ?? null),
        unitPrice,
        discountPercent,
        qty,
        unit: str(units[i] ?? null) ?? "Pcs.",
        netPrice,
        totalPrice: Math.round(netPrice * qty * 100) / 100,
        image: image instanceof File && image.size > 0 ? image : null,
        removeImage: String(removeImageFlags[i] ?? "") === "true",
        existingImagePath: str(existingImagePaths[i] ?? null),
      };
    })
    .filter((it) => it.productName);
}

function parsePaymentTerms(formData: FormData, grandTotal: number): QuotationPaymentTerm[] {
  const labels = formData.getAll("term_label");
  const percents = formData.getAll("term_percent");
  const amounts = formData.getAll("term_amount");
  const manuals = formData.getAll("term_manual");
  const terms = labels
    .map((label, i) => {
      const percent = num(percents[i]);
      // An amount keyed in by hand is kept as typed.
      if (String(manuals[i]) === "true") {
        const typed = Math.round(Math.max(0, num(amounts[i])) * 100) / 100;
        return { label: String(label ?? "").trim(), percent, amount: typed, manual: true as const };
      }
      return {
        label: String(label ?? "").trim(),
        percent,
        // Satang cut off, not rounded — equal percentages give equal amounts
        // (the terms may then add up to a satang under the total).
        amount: paymentTermAmount(grandTotal, percent),
      };
    })
    .filter((t) => t.label && ("manual" in t ? t.amount > 0 : t.percent > 0));
  return terms;
}

// The quotation's own copy of the standard Remark lines. Empty / "null" means
// "follow the per-type template", anything else is the list of lines to print.
function parsePrintNotes(value: FormDataEntryValue | null): QuotationPrintNote[] | null {
  const raw = String(value ?? "").trim();
  if (!raw || raw === "null") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed
      .map((n) => ({
        text: String((n as { text?: unknown })?.text ?? "").trim(),
        tone: NOTE_TONES.includes((n as { tone?: QuotationNoteTone })?.tone as QuotationNoteTone)
          ? ((n as { tone: QuotationNoteTone }).tone)
          : ("normal" as QuotationNoteTone),
      }))
      .filter((n) => n.text);
  } catch {
    return null;
  }
}

function parseHeader(formData: FormData) {
  return {
    quoteDate: str(formData.get("quote_date")) ?? new Date().toISOString().slice(0, 10),
    projectName: str(formData.get("project_name")),
    attn: str(formData.get("attn")),
    customerName: str(formData.get("customer_name")),
    customerAddress: str(formData.get("customer_address")),
    customerTel: str(formData.get("customer_tel")),
    customerTaxId: str(formData.get("customer_tax_id")),
    jobNumber: str(formData.get("job_number")),
    poNumber: str(formData.get("po_number")),
    deliveryDate: str(formData.get("delivery_date")),
    priceValidity: str(formData.get("price_validity")),
    remark: str(formData.get("remark")),
    printNotes: parsePrintNotes(formData.get("print_notes_json")),
    extraDiscountAmount: num(formData.get("extra_discount_amount")),
    salesRepId: str(formData.get("sales_rep_id")),
    quotationType: (QUOTATION_TYPES as string[]).includes(String(formData.get("quotation_type")))
      ? (formData.get("quotation_type") as QuotationType)
      : "ค่าของ",
  };
}

// Whether a quotation may be renumbered. Links between records go by id, but
// billing documents also carry the number as printed text (and some find the
// JOB NO. through that text), so a number already used there stays as it is.
async function checkNewDocNo(
  supabase: Awaited<ReturnType<typeof createClient>>,
  id: string,
  oldDocNo: string,
  newDocNo: string,
): Promise<string | null> {
  const taken = await supabase.from("quotations").select("id").eq("doc_no", newDocNo).neq("id", id).limit(1);
  if (taken.error) return taken.error.message;
  if (taken.data.length > 0) return `เลขที่ ${newDocNo} ถูกใช้กับใบเสนอราคาอื่นแล้ว`;

  const count = () => supabase.from("billing_note_items").select("id", { count: "exact", head: true });
  const uses = await Promise.all([
    count().eq("quotation_id", id),
    count().ilike("invoice_no_snapshot", `%${oldDocNo}%`),
    count().ilike("manual_description", `%${oldDocNo}%`),
  ]);
  for (const use of uses) {
    if (use.error) return use.error.message;
    if ((use.count ?? 0) > 0) {
      return `เปลี่ยนเลขที่ไม่ได้ — มีเอกสาร (ใบแจ้งหนี้/ใบกำกับภาษี ฯลฯ) อ้างอิง ${oldDocNo} อยู่`;
    }
  }
  return null;
}

// Best-effort side effect, not part of the quotation's own transaction — a
// failure here never blocks saving the quotation, same convention as this
// app's other secondary writes (e.g. item image uploads). Updates an
// existing customer matched by name (only the fields this quotation
// actually has a value for, so an incomplete quotation can never blank out
// contact details already on file), or creates one if no match exists —
// per the user's explicit "ข้อมูลลูกค้าที่เราทำใบเสนอราคาสามารถบันทึก
// จัดเก็บให้เลยได้มั้ยคะ" request, so every quotation's customer ends up in
// the Customers directory, not just ones that happen to already be there.
// Quotations don't collect a customer type (unlike Project Sales' own
// resolveCustomerId, which does), so a newly-created row defaults to
// "Owner" — staff can correct it later from the Customers page.
async function syncCustomerContactInfo(
  supabase: Awaited<ReturnType<typeof createClient>>,
  header: ReturnType<typeof parseHeader>,
): Promise<string | null> {
  if (!header.customerName) return null;

  const updates: Record<string, string> = {};
  if (header.attn) updates.contact_person = header.attn;
  if (header.customerAddress) updates.address = header.customerAddress;
  if (header.customerTel) updates.phone = header.customerTel;
  if (header.customerTaxId) updates.tax_id = header.customerTaxId;

  const { data: existingCustomer } = await supabase
    .from("customers")
    .select("id")
    .ilike("name", header.customerName)
    .limit(1)
    .maybeSingle();

  if (existingCustomer) {
    if (Object.keys(updates).length > 0) {
      await supabase.from("customers").update(updates).eq("id", existingCustomer.id);
    }
    return existingCustomer.id as string;
  }

  const { data: created } = await supabase
    .from("customers")
    .insert({ name: header.customerName, customer_type: "Owner", ...updates })
    .select("id")
    .single();
  return (created?.id as string | undefined) ?? null;
}

async function uploadItemImage(
  supabase: Awaited<ReturnType<typeof createClient>>,
  quotationId: string,
  file: File,
): Promise<string | null> {
  const path = `${quotationId}/${crypto.randomUUID()}.jpg`;
  const { error } = await supabase.storage.from(IMAGE_BUCKET).upload(path, file, { contentType: "image/jpeg" });
  return error ? null : path;
}

// A quotation made by copying another keeps its own copy of each picture, so
// deleting or replacing a picture on one never touches the other.
async function copyItemImage(
  supabase: Awaited<ReturnType<typeof createClient>>,
  quotationId: string,
  fromPath: string,
): Promise<string | null> {
  const path = `${quotationId}/${crypto.randomUUID()}.jpg`;
  const { error } = await supabase.storage.from(IMAGE_BUCKET).copy(fromPath, path);
  return error ? null : path;
}

export async function createQuotation(formData: FormData) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถบันทึกได้ในโหมดทดลอง" };
  }

  const header = parseHeader(formData);
  if (!header.projectName) return { error: "กรุณากรอกชื่อโครงการ" };
  if (!header.customerName) return { error: "กรุณากรอกชื่อลูกค้า" };

  const items = parseItems(formData);
  if (items.length === 0) return { error: "กรุณาเพิ่มรายการสินค้าอย่างน้อย 1 รายการ" };

  const { preVat, vat, grandTotal } = computeQuotationTotals(items, header.extraDiscountAmount);
  const paymentTerms = parsePaymentTerms(formData, grandTotal);

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const docNo = await generateDocNo(supabase);

  const { data: quotation, error: insertErr } = await supabase
    .from("quotations")
    .insert({
      doc_no: docNo,
      quote_date: header.quoteDate,
      project_name: header.projectName,
      attn: header.attn,
      customer_name: header.customerName,
      customer_address: header.customerAddress,
      customer_tel: header.customerTel,
      customer_tax_id: header.customerTaxId,
      job_number: header.jobNumber,
      po_number: header.poNumber,
      delivery_date: header.deliveryDate,
      price_validity: header.priceValidity,
      remark: header.remark,
      print_notes: header.printNotes,
      payment_terms: paymentTerms,
      pre_vat: preVat,
      extra_discount_amount: header.extraDiscountAmount,
      vat,
      sales_rep_id: header.salesRepId,
      quotation_type: header.quotationType,
      created_by: user?.id ?? null,
    })
    .select("id")
    .single();
  if (insertErr) return { error: insertErr.message };

  await syncCustomerContactInfo(supabase, header);

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    let imagePath: string | null = null;
    if (it.image) imagePath = await uploadItemImage(supabase, quotation.id, it.image);
    else if (it.existingImagePath && !it.removeImage) {
      imagePath = await copyItemImage(supabase, quotation.id, it.existingImagePath);
    }

    const { error: itemErr } = await supabase.from("quotation_items").insert({
      quotation_id: quotation.id,
      sort_order: i,
      product_code: it.productCode,
      product_name: it.productName,
      thickness: it.thickness,
      size: it.size,
      color: it.color,
      cutting_pattern: it.cuttingPattern,
      note: it.note,
      image_path: imagePath,
      unit_price: it.unitPrice,
      discount_percent: it.discountPercent,
      net_price: it.netPrice,
      qty: it.qty,
      unit: it.unit,
      total_price: it.totalPrice,
    });
    if (itemErr) return { error: `บันทึกใบเสนอราคาสำเร็จ แต่บันทึกรายการสินค้าไม่สำเร็จ: ${itemErr.message}` };
  }

  revalidatePath("/dashboard/quotations");
  return { error: null };
}

export async function updateQuotation(id: string, formData: FormData) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถบันทึกได้ในโหมดทดลอง" };
  }

  const existing = await getQuotationById(id);
  if (!existing) return { error: "ไม่พบใบเสนอราคานี้ในระบบ" };

  const header = parseHeader(formData);
  if (!header.projectName) return { error: "กรุณากรอกชื่อโครงการ" };
  if (!header.customerName) return { error: "กรุณากรอกชื่อลูกค้า" };

  const items = parseItems(formData);
  if (items.length === 0) return { error: "กรุณาเพิ่มรายการสินค้าอย่างน้อย 1 รายการ" };

  const { preVat, vat, grandTotal } = computeQuotationTotals(items, header.extraDiscountAmount);
  const paymentTerms = parsePaymentTerms(formData, grandTotal);

  const supabase = await createClient();

  const docNo = str(formData.get("doc_no")) ?? existing.docNo;
  const renumbered = docNo !== existing.docNo;
  if (renumbered) {
    const problem = await checkNewDocNo(supabase, id, existing.docNo, docNo);
    if (problem) return { error: problem };
  }

  const { error: updateErr } = await supabase
    .from("quotations")
    .update({
      doc_no: docNo,
      quote_date: header.quoteDate,
      project_name: header.projectName,
      attn: header.attn,
      customer_name: header.customerName,
      customer_address: header.customerAddress,
      customer_tel: header.customerTel,
      customer_tax_id: header.customerTaxId,
      job_number: header.jobNumber,
      po_number: header.poNumber,
      delivery_date: header.deliveryDate,
      price_validity: header.priceValidity,
      remark: header.remark,
      print_notes: header.printNotes,
      payment_terms: paymentTerms,
      pre_vat: preVat,
      extra_discount_amount: header.extraDiscountAmount,
      vat,
      sales_rep_id: header.salesRepId,
      quotation_type: header.quotationType,
    })
    .eq("id", id);
  if (updateErr) return { error: updateErr.message };

  if (renumbered) await logActivity("เปลี่ยนเลขที่ใบเสนอราคา", `${existing.docNo} → ${docNo}`);
  const customerId = await syncCustomerContactInfo(supabase, header);

  // The customer was changed on this quotation: the billing documents already
  // issued for it (and for its JOB) follow the new customer.
  const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  if (customerId && norm(existing.customerName) !== norm(header.customerName)) {
    const { moved } = await moveJobDocumentsToCustomer(supabase, {
      jobNo: header.jobNumber ?? existing.jobNumber ?? null,
      quotationId: id,
      customerId,
    });
    if (moved > 0) await logActivity("เปลี่ยนลูกค้าของเอกสารตามใบเสนอราคา", `${docNo} → ${header.customerName} (${moved} เอกสาร)`);
    revalidatePath("/dashboard/billing-documents", "layout");
  }

  // Best-effort: remove Storage objects for images the user explicitly
  // cleared or replaced, before the old item rows are deleted below.
  const survivingPaths = new Set(
    items.filter((it) => it.existingImagePath && !it.removeImage && !it.image).map((it) => it.existingImagePath as string),
  );
  const pathsToDelete = existing.items
    .map((it) => it.imagePath)
    .filter((p): p is string => !!p && !survivingPaths.has(p));
  if (pathsToDelete.length > 0) await supabase.storage.from(IMAGE_BUCKET).remove(pathsToDelete);

  const { error: deleteItemsErr } = await supabase.from("quotation_items").delete().eq("quotation_id", id);
  if (deleteItemsErr) {
    return { error: `แก้ไขข้อมูลทั่วไปสำเร็จ แต่แก้ไขรายการสินค้าไม่สำเร็จ: ${deleteItemsErr.message}` };
  }

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    let imagePath: string | null = it.removeImage ? null : it.existingImagePath;
    if (it.image) imagePath = await uploadItemImage(supabase, id, it.image);

    const { error: itemErr } = await supabase.from("quotation_items").insert({
      quotation_id: id,
      sort_order: i,
      product_code: it.productCode,
      product_name: it.productName,
      thickness: it.thickness,
      size: it.size,
      color: it.color,
      cutting_pattern: it.cuttingPattern,
      note: it.note,
      image_path: imagePath,
      unit_price: it.unitPrice,
      discount_percent: it.discountPercent,
      net_price: it.netPrice,
      qty: it.qty,
      unit: it.unit,
      total_price: it.totalPrice,
    });
    if (itemErr) return { error: `แก้ไขรายการสินค้าไม่สำเร็จ: ${itemErr.message}` };
  }

  revalidatePath("/dashboard/quotations");
  revalidatePath(`/dashboard/quotations/edit/${id}`);
  revalidatePath(`/dashboard/quotations/view/${id}`);
  return { error: null };
}

export async function updateQuotationStatus(id: string, status: "รอตอบรับ" | "ลูกค้าตอบตกลง" | "ปฏิเสธ") {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถบันทึกได้ในโหมดทดลอง" };
  }

  const supabase = await createClient();

  const { data: current } = await supabase.from("quotations").select("is_cancelled").eq("id", id).maybeSingle();
  if (current?.is_cancelled) return { error: "ใบเสนอราคานี้ถูกยกเลิกแล้ว กรุณากู้คืนก่อนจึงจะเปลี่ยนสถานะได้" };

  const updates: { status: typeof status; job_number?: string; accepted_at?: string } = { status };

  // Accepting a quotation is the moment it becomes a real production job —
  // auto-assign the next running JOB NO. so ใบลงผลิต never needs one typed
  // in by hand, unless this quotation already has one (entered on the
  // quotation form itself, or assigned here on a previous accept). Also
  // stamp accepted_at so ใบลงผลิต can sort by "just accepted" instead of
  // quote_date, which reflects when the quotation was written, not when it
  // was won — a job accepted today with an older quote_date was otherwise
  // getting buried under unrelated same-day quotations.
  if (status === "ลูกค้าตอบตกลง") {
    updates.accepted_at = new Date().toISOString();
    const { data: existing } = await supabase.from("quotations").select("job_number").eq("id", id).maybeSingle();
    if (!existing?.job_number) {
      updates.job_number = await getNextJobNo();
    }
  }

  const { error } = await supabase.from("quotations").update(updates).eq("id", id);
  if (error) return { error: error.message };

  revalidatePath("/dashboard/quotations");
  revalidatePath(`/dashboard/quotations/view/${id}`);
  revalidatePath("/dashboard/quotations/production-orders");
  return { error: null };
}

// ยกเลิก keeps the quotation on the list (unlike delete) but takes it out of the
// month totals, ใบลงผลิต and the billing pickers. Reversible with กู้คืน. A
// quotation already turned into a Project Sales job, or already referenced by
// an accounting document, cannot be cancelled — those still rely on it.
export async function cancelQuotation(id: string, cancelled: boolean) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถบันทึกได้ในโหมดทดลอง" };
  }

  const supabase = await createClient();
  const { data: quotation, error: findErr } = await supabase
    .from("quotations")
    .select("doc_no, status, production_cancelled, converted_project_id")
    .eq("id", id)
    .maybeSingle();
  if (findErr) return { error: findErr.message };
  if (!quotation) return { error: "ไม่พบใบเสนอราคานี้ในระบบ" };

  if (cancelled) {
    // An accepted quotation is already a ใบลงผลิต. It can only be cancelled once
    // that production order has been cancelled first.
    if (quotation.status === "ลูกค้าตอบตกลง" && !quotation.production_cancelled) {
      return { error: "ใบเสนอราคานี้ลงผลิตแล้ว กรุณายกเลิกใบลงผลิตก่อน จึงจะยกเลิกใบเสนอราคาได้" };
    }
    if (quotation.converted_project_id) {
      return { error: "ใบเสนอราคานี้แปลงเป็น Project Sales แล้ว ยกเลิกไม่ได้" };
    }
    const { count, error: usedErr } = await supabase
      .from("billing_note_items")
      .select("id", { count: "exact", head: true })
      .eq("quotation_id", id);
    if (usedErr) return { error: usedErr.message };
    if ((count ?? 0) > 0) {
      return { error: "มีเอกสาร (ใบแจ้งหนี้/ใบกำกับภาษี ฯลฯ) อ้างอิงใบเสนอราคานี้อยู่ ยกเลิกไม่ได้" };
    }
  }

  const { data, error } = await supabase
    .from("quotations")
    .update({ is_cancelled: cancelled, cancelled_at: cancelled ? new Date().toISOString() : null })
    .eq("id", id)
    .select("id");
  if (error) return { error: error.message };
  if (!data || data.length === 0) return { error: "ไม่มีสิทธิ์ยกเลิกรายการนี้" };

  await logActivity(cancelled ? "ยกเลิกใบเสนอราคา" : "กู้คืนใบเสนอราคา", quotation.doc_no);
  revalidatePath("/dashboard/quotations");
  revalidatePath("/dashboard/quotations/production-orders");
  return { error: null };
}

export async function deleteQuotation(id: string) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถลบได้ในโหมดทดลอง" };
  }

  const existing = await getQuotationById(id);
  if (!existing) return { error: "ไม่พบใบเสนอราคานี้ในระบบ" };

  const supabase = await createClient();

  const imagePaths = existing.items.map((it) => it.imagePath).filter((p): p is string => !!p);
  if (imagePaths.length > 0) await supabase.storage.from(IMAGE_BUCKET).remove(imagePaths);

  const { error } = await supabase.from("quotations").delete().eq("id", id);
  if (error) return { error: error.message };

  await logActivity("ลบใบเสนอราคา", existing.docNo);
  revalidatePath("/dashboard/quotations");
  return { error: null };
}

// Marks the quote accepted; the caller then navigates to
// /dashboard/project-sales/new?fromQuotation={id}, which reads this
// quotation server-side and prefills the create form (customer/project
// name/items) via the same field shape edit mode already uses.
export async function convertQuotationToProjectSale(id: string) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถแปลงได้ในโหมดทดลอง" };
  }

  const quotation = await getQuotationById(id);
  if (!quotation) return { error: "ไม่พบใบเสนอราคานี้ในระบบ" };

  const result = await updateQuotationStatus(id, "ลูกค้าตอบตกลง");
  if (result.error) return { error: result.error };

  return { error: null };
}
