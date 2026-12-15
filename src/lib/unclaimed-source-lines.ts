// Which quotation lines on source documents (e.g. ใบแจ้งหนี้) are still open for
// the next document (e.g. ใบวางบิล).
//
// One quotation is often billed in several installments, each with its own
// source document, so a quotation already being on a ใบวางบิล must not hide all
// of them: every claim uses up exactly ONE source line. The claim is matched to
// the line with the same amount that already existed on the claim's date (the
// latest such one), falling back to the oldest open line of that quotation.
export function unclaimedSourceLines<
  T extends { quotationId: string; docDate: string; netPayable: number; grossAmount: number },
>(lines: T[], claims: { quotationId: string; amount: number; docDate: string }[]): T[] {
  const open = new Set(lines);
  const oldestFirst = [...lines].sort((a, b) => a.docDate.localeCompare(b.docDate));

  for (const claim of [...claims].sort((a, b) => a.docDate.localeCompare(b.docDate))) {
    const candidates = oldestFirst.filter((l) => open.has(l) && l.quotationId === claim.quotationId);
    if (candidates.length === 0) continue;
    const sameAmount = candidates.filter(
      (l) => Math.abs(l.netPayable - claim.amount) < 1 || Math.abs(l.grossAmount - claim.amount) < 1,
    );
    const pool = sameAmount.length > 0 ? sameAmount : candidates;
    const existing = pool.filter((l) => l.docDate <= claim.docDate);
    open.delete(existing.length > 0 ? existing[existing.length - 1] : pool[0]);
  }

  return lines.filter((l) => open.has(l));
}
