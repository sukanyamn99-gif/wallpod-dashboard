"use server";

import { revalidatePath } from "next/cache";
import { createClient, isSupabaseConfigured } from "@/lib/supabase/server";
import { logActivity } from "@/lib/activity-log";
import { getCurrentProfile } from "@/lib/data/profile";
import { getPurchaseOrderById } from "@/lib/data/purchase-orders";
import { canEditPurchaseOrder } from "@/lib/purchase-order-edit";

function num(v: FormDataEntryValue | null): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function str(v: FormDataEntryValue | null): string | null {
  const s = String(v ?? "").trim();
  return s === "" ? null : s;
}

function revalidateConsumers() {
  revalidatePath("/dashboard/purchase-orders");
}

async function generateDocNo(supabase: Awaited<ReturnType<typeof createClient>>): Promise<string> {
  const now = new Date();
  const yy = String(now.getFullYear() + 543 - 2500).padStart(2, "0");
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const prefix = `PO${yy}${mm}`;

  const { data, error } = await supabase.from("purchase_orders").select("doc_no").like("doc_no", `${prefix}%`);
  if (error) throw error;

  let max = 0;
  for (const row of data ?? []) {
    const n = parseInt(row.doc_no.slice(prefix.length), 10);
    if (Number.isFinite(n)) max = Math.max(max, n);
  }
  const seq = String(max + 1).padStart(3, "0");
  return `${prefix}${seq}`;
}

export async function createPurchaseOrder(formData: FormData) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถบันทึกได้ในโหมดทดลอง" };
  }

  const requestId = str(formData.get("request_id"));
  if (!requestId) return { error: "กรุณาเลือกใบขอซื้อที่อนุมัติแล้ว" };

  const supplierId = str(formData.get("supplier_id"));
  const expectedDate = str(formData.get("expected_date"));
  const note = str(formData.get("note"));
  const creditDays = num(formData.get("credit_days"));
  const discountAmount = num(formData.get("discount_amount"));
  const whtPercent = num(formData.get("wht_percent"));

  const itemIds = formData.getAll("item_product_id");
  const itemNames = formData.getAll("item_name");
  const itemSkus = formData.getAll("item_sku");
  const itemUnits = formData.getAll("item_unit");
  const itemQuantities = formData.getAll("item_quantity");
  const itemUnitPrices = formData.getAll("item_unit_price");
  const items = itemIds
    .map((id, i) => ({
      // Empty when this line came from a ใบขอซื้อ item with no catalog
      // entry yet — must not be dropped on that account.
      stockProductId: str(id),
      name: String(itemNames[i] ?? "").trim(),
      sku: String(itemSkus[i] ?? "").trim() || null,
      unit: String(itemUnits[i] ?? "ชิ้น"),
      quantity: num(itemQuantities[i]),
      unitPrice: num(itemUnitPrices[i]),
    }))
    .filter((it) => it.name && it.quantity > 0);

  if (items.length === 0) return { error: "กรุณาเพิ่มรายการสินค้าอย่างน้อย 1 รายการ" };

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const docNo = await generateDocNo(supabase);

  const { data: order, error: insertErr } = await supabase
    .from("purchase_orders")
    .insert({
      doc_no: docNo,
      request_id: requestId,
      supplier_id: supplierId,
      ordered_by: user?.id ?? null,
      expected_date: expectedDate,
      note,
      credit_days: creditDays,
      discount_amount: discountAmount,
      wht_percent: whtPercent,
    })
    .select("id")
    .single();
  if (insertErr) return { error: insertErr.message };

  const { error: itemsErr } = await supabase.from("purchase_order_items").insert(
    items.map((it) => ({
      order_id: order.id,
      stock_product_id: it.stockProductId,
      product_name_snapshot: it.name,
      product_sku_snapshot: it.sku,
      unit_snapshot: it.unit,
      quantity: it.quantity,
      unit_price: it.unitPrice,
    })),
  );
  if (itemsErr) return { error: `บันทึกใบสั่งซื้อสำเร็จ แต่บันทึกรายการสินค้าไม่สำเร็จ: ${itemsErr.message}` };

  revalidateConsumers();
  return { error: null, id: order.id as string };
}

// Existing lines are updated in place rather than replaced: receipts point at
// the line's id, and a new id would make what was already received disappear
// from the order.
export async function updatePurchaseOrder(id: string, formData: FormData) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถบันทึกได้ในโหมดทดลอง" };
  }

  const profile = await getCurrentProfile();
  if (!profile) return { error: "กรุณาเข้าสู่ระบบ" };
  const existing = await getPurchaseOrderById(id);
  if (!existing) return { error: "ไม่พบใบสั่งซื้อนี้ในระบบ" };
  if (!canEditPurchaseOrder(profile, existing)) return { error: "ไม่มีสิทธิ์แก้ไขใบสั่งซื้อนี้" };

  const itemRowIds = formData.getAll("item_id");
  const itemProductIds = formData.getAll("item_product_id");
  const itemNames = formData.getAll("item_name");
  const itemSkus = formData.getAll("item_sku");
  const itemUnits = formData.getAll("item_unit");
  const itemQuantities = formData.getAll("item_quantity");
  const itemUnitPrices = formData.getAll("item_unit_price");
  const items = itemRowIds.map((rowId, i) => ({
    id: str(rowId),
    stockProductId: str(itemProductIds[i] ?? null),
    name: String(itemNames[i] ?? "").trim(),
    sku: String(itemSkus[i] ?? "").trim() || null,
    unit: String(itemUnits[i] ?? "").trim() || "ชิ้น",
    quantity: num(itemQuantities[i]),
    unitPrice: num(itemUnitPrices[i]),
    sortOrder: i + 1,
  }));

  // Everything is checked before anything is written. A half-filled line is
  // refused rather than skipped, which would delete an existing one.
  if (items.length === 0) return { error: "กรุณาเพิ่มรายการสินค้าอย่างน้อย 1 รายการ" };
  if (items.some((it) => !it.name || it.quantity <= 0)) {
    return { error: "ทุกรายการต้องมีชื่อสินค้าและจำนวนมากกว่า 0" };
  }
  const existingIds = new Set(existing.items.map((it) => it.id));
  if (items.some((it) => it.id && !existingIds.has(it.id))) {
    return { error: "รายการในใบสั่งซื้อมีการเปลี่ยนแปลงระหว่างแก้ไข กรุณารีเฟรชหน้าแล้วลองใหม่" };
  }
  const submittedById = new Map(items.filter((it) => it.id).map((it) => [it.id as string, it]));
  for (const old of existing.items) {
    if (old.receivedQuantity <= 0) continue;
    const next = submittedById.get(old.id);
    if (!next) return { error: `ลบ "${old.productName}" ไม่ได้ — รับสินค้าแล้ว ${old.receivedQuantity} ${old.unit}` };
    if (next.quantity < old.receivedQuantity) {
      return { error: `จำนวนของ "${old.productName}" ต้องไม่น้อยกว่าที่รับแล้ว (${old.receivedQuantity} ${old.unit})` };
    }
  }

  const supabase = await createClient();

  // .select() because a blocked update returns no error, just no rows.
  const { data: updated, error: headerErr } = await supabase
    .from("purchase_orders")
    .update({
      supplier_id: str(formData.get("supplier_id")),
      expected_date: str(formData.get("expected_date")),
      note: str(formData.get("note")),
      credit_days: num(formData.get("credit_days")),
      discount_amount: num(formData.get("discount_amount")),
      wht_percent: num(formData.get("wht_percent")),
    })
    .eq("id", id)
    .select("id");
  if (headerErr) return { error: headerErr.message };
  if (!updated || updated.length === 0) {
    return { error: "บันทึกไม่สำเร็จ — ฐานข้อมูลยังไม่อนุญาตให้แก้ไขใบสั่งซื้อ (ต้องรัน migration_118 ก่อน)" };
  }

  const newRows = [];
  for (const it of items) {
    const row = {
      stock_product_id: it.stockProductId,
      product_name_snapshot: it.name,
      product_sku_snapshot: it.sku,
      unit_snapshot: it.unit,
      quantity: it.quantity,
      unit_price: it.unitPrice,
      sort_order: it.sortOrder,
    };
    if (!it.id) {
      newRows.push({ order_id: id, ...row });
      continue;
    }
    const { data: updatedItem, error } = await supabase
      .from("purchase_order_items")
      .update(row)
      .eq("id", it.id)
      .select("id");
    if (error) return { error: `แก้ไขรายการ "${it.name}" ไม่สำเร็จ: ${error.message}` };
    if (!updatedItem || updatedItem.length === 0) return { error: `แก้ไขรายการ "${it.name}" ไม่สำเร็จ` };
  }

  if (newRows.length > 0) {
    const { error } = await supabase.from("purchase_order_items").insert(newRows);
    if (error) return { error: `เพิ่มรายการใหม่ไม่สำเร็จ: ${error.message}` };
  }

  const removedIds = existing.items.filter((it) => !submittedById.has(it.id)).map((it) => it.id);
  if (removedIds.length > 0) {
    const { data: removed, error } = await supabase
      .from("purchase_order_items")
      .delete()
      .in("id", removedIds)
      .select("id");
    if (error) return { error: `ลบรายการไม่สำเร็จ: ${error.message}` };
    if ((removed?.length ?? 0) !== removedIds.length) return { error: "ลบบางรายการไม่สำเร็จ กรุณาตรวจสอบใบสั่งซื้อ" };
  }

  await logActivity("แก้ไขใบสั่งซื้อ", existing.docNo);
  revalidateConsumers();
  revalidatePath(`/dashboard/purchase-orders/view/${id}`);
  revalidatePath("/dashboard/purchase-order-receipts");
  return { error: null };
}

export async function deletePurchaseOrder(id: string) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถลบได้ในโหมดทดลอง" };
  }

  const supabase = await createClient();
  const { data: order } = await supabase.from("purchase_orders").select("doc_no").eq("id", id).single();
  const { error } = await supabase.from("purchase_orders").delete().eq("id", id);
  if (error) return { error: error.message };

  await logActivity("ลบใบสั่งซื้อ", order?.doc_no ?? null);
  revalidateConsumers();
  return { error: null };
}
