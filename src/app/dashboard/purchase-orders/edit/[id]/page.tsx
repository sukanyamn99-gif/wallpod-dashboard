import { Suspense } from "react";
import { redirect } from "next/navigation";
import Link from "next/link";
import { getPurchaseOrderById } from "@/lib/data/purchase-orders";
import { getSuppliers } from "@/lib/data/suppliers";
import { getStockProducts } from "@/lib/data/stock";
import { getCurrentProfile } from "@/lib/data/profile";
import { canAccessPage } from "@/lib/permissions";
import { canEditPurchaseOrder } from "@/lib/purchase-order-edit";
import { PurchaseOrderForm } from "../../purchase-order-form";

export default async function EditPurchaseOrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const profile = await getCurrentProfile();
  if (!profile) redirect("/login");
  if (!canAccessPage(profile.role, "/dashboard/purchase-orders")) redirect("/dashboard/sales");

  const order = await getPurchaseOrderById(id);
  const backHref = order ? `/dashboard/purchase-orders/view/${id}` : "/dashboard/purchase-orders";

  let blockedReason: string | null = null;
  if (!order) blockedReason = "ไม่พบใบสั่งซื้อนี้ในระบบ";
  else if (!canEditPurchaseOrder(profile, order)) blockedReason = "ไม่มีสิทธิ์แก้ไขใบสั่งซื้อนี้";

  const [suppliers, stockProducts] = blockedReason
    ? [[], []]
    : await Promise.all([getSuppliers(), getStockProducts()]);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold">{order ? `แก้ไขใบสั่งซื้อ ${order.docNo}` : "ไม่พบข้อมูล"}</h1>
        <p className="text-sm text-muted-foreground">
          <Link href={backHref} className="underline underline-offset-2">
            ← กลับ
          </Link>
        </p>
      </div>

      {blockedReason || !order ? (
        <p className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{blockedReason}</p>
      ) : (
        // The form reads ?requestId= (useSearchParams), which needs a Suspense boundary.
        <Suspense>
          <PurchaseOrderForm order={order} approvedRequests={[]} suppliers={suppliers} stockProducts={stockProducts} />
        </Suspense>
      )}
    </div>
  );
}
