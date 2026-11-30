import type { PettyCashTransaction } from "@/lib/types";

// Every JOB a petty cash entry's cost is attributed to, for list / print display.
// Falls back to the header's single jobNo for an entry with no allocation rows.
export function pettyCashJobNos(t: Pick<PettyCashTransaction, "jobNo" | "jobAllocations">): string[] {
  if (t.jobAllocations.length > 0) return t.jobAllocations.map((a) => a.jobNo);
  return t.jobNo ? [t.jobNo] : [];
}
