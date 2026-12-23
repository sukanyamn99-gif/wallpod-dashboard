import type { createClient } from "@/lib/supabase/server";

type Supabase = Awaited<ReturnType<typeof createClient>>;

// A billing document (ใบแจ้งหนี้ / ใบวางบิล / ใบกำกับภาษี / ใบเสร็จรับเงิน) keeps
// the customer it was issued to as billing_notes.customer_id. When the customer
// of a JOB is corrected on its quotation or in Project Sales, the documents
// already issued for that JOB would keep pointing at the old customer — this
// moves them to the new one.
//
// A document belongs to the JOB when its job_no matches, or when one of its
// lines is an installment (payment) of the JOB's project or a quotation of the
// JOB. A document that also carries lines of some OTHER job (a receipt bundling
// several jobs) is left alone: moving it would drag the other job's lines to
// the wrong customer. Typed lines (no payment/quotation link) don't count
// against it.
//
// Best-effort, like this app's other secondary writes — a failure here never
// blocks saving the quotation / project. Returns how many documents moved and
// how many were skipped.
export async function moveJobDocumentsToCustomer(
  supabase: Supabase,
  opts: { jobNo: string | null; quotationId?: string | null; customerId: string },
): Promise<{ moved: number; skipped: number }> {
  const { jobNo, quotationId, customerId } = opts;
  if (!jobNo && !quotationId) return { moved: 0, skipped: 0 };

  // The JOB's own installments and quotations.
  const paymentIds = new Set<string>();
  const quotationIds = new Set<string>();
  if (quotationId) quotationIds.add(quotationId);
  if (jobNo) {
    const { data: projects } = await supabase.from("projects").select("id").eq("job_no", jobNo);
    const projectIds = (projects ?? []).map((p) => p.id as string);
    if (projectIds.length > 0) {
      const { data: payments } = await supabase.from("payments").select("id").in("project_id", projectIds);
      for (const p of payments ?? []) paymentIds.add(p.id as string);
    }
    const { data: quotations } = await supabase.from("quotations").select("id").eq("job_number", jobNo);
    for (const q of quotations ?? []) quotationIds.add(q.id as string);
  }

  // Documents that belong to the JOB.
  const docIds = new Set<string>();
  if (jobNo) {
    const { data } = await supabase.from("billing_notes").select("id").eq("job_no", jobNo);
    for (const d of data ?? []) docIds.add(d.id as string);
  }
  if (paymentIds.size > 0) {
    const { data } = await supabase.from("billing_note_items").select("billing_note_id").in("payment_id", [...paymentIds]);
    for (const d of data ?? []) docIds.add(d.billing_note_id as string);
  }
  if (quotationIds.size > 0) {
    const { data } = await supabase.from("billing_note_items").select("billing_note_id").in("quotation_id", [...quotationIds]);
    for (const d of data ?? []) docIds.add(d.billing_note_id as string);
  }
  if (docIds.size === 0) return { moved: 0, skipped: 0 };

  // Keep only the documents whose linked lines all belong to this JOB.
  const { data: items } = await supabase
    .from("billing_note_items")
    .select("billing_note_id, payment_id, quotation_id")
    .in("billing_note_id", [...docIds]);
  const foreign = new Set<string>();
  for (const it of items ?? []) {
    const pid = it.payment_id as string | null;
    const qid = it.quotation_id as string | null;
    if ((pid && !paymentIds.has(pid)) || (qid && !quotationIds.has(qid))) foreign.add(it.billing_note_id as string);
  }
  const movable = [...docIds].filter((id) => !foreign.has(id));
  const skipped = docIds.size - movable.length;
  if (movable.length === 0) return { moved: 0, skipped };

  // RLS can turn a blocked update into "no rows, no error", so count what
  // actually changed.
  const { data: updated } = await supabase
    .from("billing_notes")
    .update({ customer_id: customerId })
    .in("id", movable)
    .neq("customer_id", customerId)
    .select("id");
  return { moved: (updated ?? []).length, skipped };
}
