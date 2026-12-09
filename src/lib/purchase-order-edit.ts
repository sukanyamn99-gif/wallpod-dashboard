import type { PurchaseOrder } from "@/lib/types";

// Who may edit a ใบสั่งซื้อ — mirrors the database policy in migration_118:
// owner/manager, or whoever issued it. Lines that goods have already been
// received against are protected separately (see updatePurchaseOrder).
export function canEditPurchaseOrder(
  profile: { id: string; role: string },
  order: Pick<PurchaseOrder, "orderedById">,
): boolean {
  return profile.role === "owner" || profile.role === "manager" || order.orderedById === profile.id;
}
