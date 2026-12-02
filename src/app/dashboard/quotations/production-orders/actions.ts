"use server";

import { revalidatePath } from "next/cache";
import { createClient, isSupabaseConfigured } from "@/lib/supabase/server";
import { logActivity } from "@/lib/activity-log";

function str(v: FormDataEntryValue | null): string | null {
  const s = String(v ?? "").trim();
  return s === "" ? null : s;
}

// Writes straight onto quotations.job_number / quotation_items.product_code
// — the same columns the original quotation form already edits — so this
// page is a second, focused entry point onto that data, not a separate
// copy of it. Everything else about the quotation (items' pricing,
// customer info, remark, etc.) is untouched.
export async function updateProductionInfo(quotationId: string, formData: FormData) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถบันทึกได้ในโหมดทดลอง" };
  }

  const jobNumber = str(formData.get("job_number"));
  const itemIds = formData.getAll("item_id").map((v) => String(v));
  const itemProductCodes = formData.getAll("item_product_code").map((v) => str(v));

  const supabase = await createClient();

  const { error: quoteErr } = await supabase.from("quotations").update({ job_number: jobNumber }).eq("id", quotationId);
  if (quoteErr) return { error: quoteErr.message };

  for (let i = 0; i < itemIds.length; i++) {
    const { error } = await supabase
      .from("quotation_items")
      .update({ product_code: itemProductCodes[i] })
      .eq("id", itemIds[i]);
    if (error) {
      return { error: `บันทึกเลขที่ Job สำเร็จ แต่บันทึกรหัสสินค้าบางรายการไม่สำเร็จ: ${error.message}` };
    }
  }

  revalidatePath("/dashboard/quotations/production-orders");
  revalidatePath("/dashboard/quotations");
  revalidatePath(`/dashboard/quotations/view/${quotationId}`);
  return { error: null };
}

// Cancels/restores just this quotation's ใบลงผลิต — a separate, reversible
// flag from quotations.status (see production_cancelled's own comment in
// the schema), so cancelling here never touches "ลูกค้าตอบตกลง" and the
// row stays visible (with a badge) rather than disappearing from every
// other view that depends on that status.
//
// The job in Project Sales that carries the same JOB NO. is cancelled (or
// restored) along with it. The JOB NO. stays on the quotation and the project
// either way, so a cancelled job still counts in the numbering.
export async function setProductionOrderCancelled(quotationId: string, cancelled: boolean) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถบันทึกได้ในโหมดทดลอง" };
  }

  const supabase = await createClient();
  const { data: quotation, error: findErr } = await supabase
    .from("quotations")
    .select("job_number")
    .eq("id", quotationId)
    .maybeSingle();
  if (findErr) return { error: findErr.message };
  if (!quotation) return { error: "ไม่พบใบลงผลิตนี้" };

  const { error } = await supabase
    .from("quotations")
    .update({ production_cancelled: cancelled })
    .eq("id", quotationId);
  if (error) return { error: error.message };

  const jobNo = quotation.job_number?.trim();
  if (jobNo) {
    const { data: projects, error: projectsErr } = await supabase.from("projects").select("id").eq("job_no", jobNo);
    if (projectsErr) return { error: `${cancelled ? "ยกเลิก" : "กู้คืน"}ใบลงผลิตแล้ว แต่หางานใน Project Sales ไม่สำเร็จ: ${projectsErr.message}` };
    if (projects && projects.length > 0) {
      const { data: changed, error: projectErr } = await supabase
        .from("projects")
        .update({ is_cancelled: cancelled })
        .in("id", projects.map((p) => p.id))
        .select("id");
      if (projectErr) return { error: `${cancelled ? "ยกเลิก" : "กู้คืน"}ใบลงผลิตแล้ว แต่${cancelled ? "ยกเลิก" : "กู้คืน"}งานใน Project Sales ไม่สำเร็จ: ${projectErr.message}` };
      if (!changed || changed.length === 0) {
        return { error: `${cancelled ? "ยกเลิก" : "กู้คืน"}ใบลงผลิตแล้ว แต่ไม่มีสิทธิ์${cancelled ? "ยกเลิก" : "กู้คืน"}งานใน Project Sales` };
      }
      await logActivity(cancelled ? "ยกเลิกงาน" : "กู้คืนงาน", jobNo);
    }
  }

  revalidatePath("/dashboard/quotations/production-orders");
  revalidatePath(`/dashboard/quotations/production-orders/${quotationId}`);
  revalidatePath("/dashboard/project-sales");
  revalidatePath("/dashboard/sales");
  return { error: null };
}

// Everything that carries a JOB NO. as plain text. A JOB with any of these cannot
// be deleted: freeing its number would leave them pointing at a number the next
// job is handed.
const JOB_REFERENCES: { table: string; column: string; label: string }[] = [
  { table: "stock_requisitions", column: "job_no", label: "ใบเบิกสินค้า" },
  { table: "payment_vouchers", column: "job_no", label: "ใบสำคัญจ่าย" },
  { table: "payment_voucher_job_allocations", column: "job_no", label: "ใบสำคัญจ่าย" },
  { table: "petty_cash_transactions", column: "job_no", label: "เงินสดย่อย" },
  { table: "petty_cash_job_allocations", column: "job_no", label: "เงินสดย่อย" },
  { table: "billing_notes", column: "job_no", label: "ใบแจ้งหนี้/ใบวางบิล/ใบกำกับภาษี/ใบเสร็จ" },
  { table: "finished_goods", column: "job_no", label: "สินค้าสำเร็จรูป" },
  { table: "purchase_requests", column: "job_no", label: "ใบขอซื้อ" },
];

// Deletes the ใบลงผลิต for good: the job in Project Sales is deleted with it and
// the JOB NO. is freed, so the next job takes it again. The quotation itself is
// kept — it goes back to รอตอบรับ with no JOB NO. and no production order —
// because it is the customer's document and may still be wanted.
export async function deleteProductionOrder(quotationId: string) {
  if (!isSupabaseConfigured()) {
    return { error: "ยังไม่ได้ตั้งค่า Supabase — ไม่สามารถลบได้ในโหมดทดลอง" };
  }

  const supabase = await createClient();
  const { data: quotation, error: findErr } = await supabase
    .from("quotations")
    .select("id, doc_no, job_number")
    .eq("id", quotationId)
    .maybeSingle();
  if (findErr) return { error: findErr.message };
  if (!quotation) return { error: "ไม่พบใบลงผลิตนี้" };
  const jobNo = quotation.job_number?.trim() || null;

  const blockers = new Map<string, number>();
  const note = (label: string, count: number | null) => {
    if (count && count > 0) blockers.set(label, Math.max(blockers.get(label) ?? 0, count));
  };

  const { count: billed, error: billedErr } = await supabase
    .from("billing_note_items")
    .select("id", { count: "exact", head: true })
    .eq("quotation_id", quotationId);
  if (billedErr) return { error: billedErr.message };
  note("เอกสารที่อ้างอิงใบเสนอราคานี้ (ใบแจ้งหนี้/ใบกำกับภาษี ฯลฯ)", billed);

  let projectIds: string[] = [];
  if (jobNo) {
    for (const ref of JOB_REFERENCES) {
      const { count, error } = await supabase
        .from(ref.table)
        .select("id", { count: "exact", head: true })
        .eq(ref.column, jobNo);
      if (error) return { error: error.message };
      note(ref.label, count);
    }

    const { data: projects, error: projectsErr } = await supabase.from("projects").select("id").eq("job_no", jobNo);
    if (projectsErr) return { error: projectsErr.message };
    projectIds = (projects ?? []).map((p) => p.id);

    if (projectIds.length > 0) {
      const { data: payments, error: paymentsErr } = await supabase
        .from("payments")
        .select("id")
        .in("project_id", projectIds);
      if (paymentsErr) return { error: paymentsErr.message };
      const paymentIds = (payments ?? []).map((p) => p.id);
      if (paymentIds.length > 0) {
        const { count, error } = await supabase
          .from("billing_note_items")
          .select("id", { count: "exact", head: true })
          .in("payment_id", paymentIds);
        if (error) return { error: error.message };
        note("เอกสารที่ผูกกับงวดชำระของงานนี้", count);
      }
    }
  }

  if (blockers.size > 0) {
    const list = [...blockers].map(([label, count]) => `${label} ${count} รายการ`).join(", ");
    return { error: `ลบไม่ได้ — ยังมีเอกสารอ้างอิงงานนี้อยู่: ${list} ใช้ปุ่มยกเลิกแทน หรือจัดการเอกสารเหล่านั้นก่อน` };
  }

  if (projectIds.length > 0) {
    const { data: deleted, error: deleteErr } = await supabase.from("projects").delete().in("id", projectIds).select("id");
    if (deleteErr) return { error: `ลบงานใน Project Sales ไม่สำเร็จ: ${deleteErr.message}` };
    if (!deleted || deleted.length === 0) return { error: "ไม่มีสิทธิ์ลบงานใน Project Sales" };
  }

  const { data: reverted, error: revertErr } = await supabase
    .from("quotations")
    .update({ job_number: null, status: "รอตอบรับ", accepted_at: null, production_cancelled: false })
    .eq("id", quotationId)
    .select("id");
  if (revertErr) {
    return { error: `ลบงานใน Project Sales แล้ว แต่ถอนใบลงผลิตไม่สำเร็จ: ${revertErr.message}` };
  }
  if (!reverted || reverted.length === 0) {
    return { error: "ลบงานใน Project Sales แล้ว แต่ไม่มีสิทธิ์ถอนใบลงผลิต" };
  }

  await logActivity("ลบใบลงผลิต", `${quotation.doc_no}${jobNo ? ` (${jobNo})` : ""}`);
  revalidatePath("/dashboard/quotations/production-orders");
  revalidatePath("/dashboard/quotations");
  revalidatePath("/dashboard/project-sales");
  revalidatePath("/dashboard/sales");
  return { error: null };
}
