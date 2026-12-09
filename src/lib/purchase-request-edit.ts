import type { PurchaseRequest } from "@/lib/types";

// Who may edit a ใบขอซื้อ — mirrors the database policy in migration_096:
//  - the requester, but only while it is still pending approval;
//  - owner/manager at any time. An approved/rejected request goes back to
//    pending when they save, so it gets approved again — unless a ใบสั่งซื้อ
//    has already been issued from it, in which case its status stays.
// The PO copied the items, so editing the request never changes the PO.
export function canEditPurchaseRequest(
  profile: { id: string; role: string },
  request: Pick<PurchaseRequest, "requestedById" | "status" | "hasPurchaseOrder">,
): boolean {
  const isAdmin = profile.role === "owner" || profile.role === "manager";
  if (request.status === "รออนุมัติ" && !request.hasPurchaseOrder) {
    return isAdmin || request.requestedById === profile.id;
  }
  return isAdmin;
}
