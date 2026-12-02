"use client";

import { useMemo, useState, useTransition } from "react";
import { MonthTabs, filterByMonth, useDocMonth } from "@/components/dashboard/month-tabs";
import Link from "next/link";
import { Ban, Check, Eye, FileOutput, FolderCheck, Pencil, RotateCcw, Trash2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { ProductionOrder } from "@/lib/types";
import { formatTHB } from "@/lib/format";
import { deleteProductionOrder, setProductionOrderCancelled } from "./actions";

function CancelButton({ order }: { order: ProductionOrder }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  function handleToggle() {
    setError(null);
    startTransition(async () => {
      const result = await setProductionOrderCancelled(order.id, !order.isCancelled);
      if (result.error) setError(result.error);
      setConfirming(false);
    });
  }

  // Restoring is non-destructive — no confirm step needed, matches
  // cancel's own asymmetry elsewhere in this app (e.g. Project Sales'
  // cancel/restore).
  if (!order.isCancelled) {
    if (confirming) {
      return (
        <div className="flex flex-col gap-1">
          <div className="flex gap-1">
            <Button
              size="icon-sm"
              variant="destructive"
              onClick={handleToggle}
              disabled={pending}
              title={`ยืนยันยกเลิกใบลงผลิต "${order.docNo}" (งานใน Project Sales จะถูกยกเลิกด้วย)`}
            >
              <Check className="h-3.5 w-3.5" />
            </Button>
            <Button size="icon-sm" variant="outline" onClick={() => setConfirming(false)} disabled={pending} title="ยกเลิก">
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
          {error && <p className="text-xs text-destructive">{error}</p>}
        </div>
      );
    }
    return (
      <div className="flex flex-col gap-1">
        <Button size="icon-sm" variant="outline" onClick={() => setConfirming(true)} title="ยกเลิกใบลงผลิต (และงานใน Project Sales) — เลข Job ยังนับต่อ">
          <Ban className="h-3.5 w-3.5" />
        </Button>
        {error && <p className="text-xs text-destructive">{error}</p>}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      <Button size="icon-sm" variant="outline" onClick={handleToggle} disabled={pending} title="กู้คืนใบลงผลิต (และงานใน Project Sales)">
        <RotateCcw className="h-3.5 w-3.5" />
      </Button>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

function DeleteButton({ order }: { order: ProductionOrder }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  function handleDelete() {
    setError(null);
    startTransition(async () => {
      const result = await deleteProductionOrder(order.id);
      if (result.error) setError(result.error);
      setConfirming(false);
    });
  }

  if (confirming) {
    return (
      <div className="flex flex-col gap-1">
        <div className="flex gap-1">
          <Button
            size="icon-sm"
            variant="destructive"
            onClick={handleDelete}
            disabled={pending}
            title={`ยืนยันลบใบลงผลิต "${order.docNo}"${order.jobNumber ? ` และงาน ${order.jobNumber} ใน Project Sales` : ""} — ลบแล้วกู้คืนไม่ได้`}
          >
            <Check className="h-3.5 w-3.5" />
          </Button>
          <Button size="icon-sm" variant="outline" onClick={() => setConfirming(false)} disabled={pending} title="ไม่ลบ">
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
        <p className="max-w-56 text-xs text-destructive">
          ลบแล้วกู้คืนไม่ได้ — งาน {order.jobNumber ?? ""} ใน Project Sales จะถูกลบด้วย และเลข Job นี้จะว่างให้งานใหม่ใช้
        </p>
        {error && <p className="max-w-56 text-xs text-destructive">{error}</p>}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1">
      <Button
        size="icon-sm"
        variant="destructive"
        onClick={() => setConfirming(true)}
        title="ลบใบลงผลิต (ลบงานใน Project Sales ด้วย และคืนเลข Job)"
      >
        <Trash2 className="h-3.5 w-3.5" />
      </Button>
      {error && <p className="max-w-56 text-xs text-destructive">{error}</p>}
    </div>
  );
}

export function ProductionOrdersTable({
  orders,
  existingProjectJobNos,
  invoicesByQuotationId = {},
}: {
  // ใบเสนอราคา id -> the ใบแจ้งหนี้ already issued for it, if any.
  invoicesByQuotationId?: Record<string, { id: string; docNo: string }>;
  orders: ProductionOrder[];
  // Which accepted quotations already have a real WALLPOD Project Sales
  // entry recorded — per explicit feedback, staff must record that first
  // before being let into ใบลงผลิต, so a job missing from this set gets
  // flagged here and routed to record the Project instead of editing.
  existingProjectJobNos: string[];
}) {
  const [query, setQuery] = useState("");
  const [month, setMonth] = useDocMonth();
  const monthRows = useMemo(() => filterByMonth(orders, (row) => row.quoteDate, month), [orders, month]);
  const projectJobNoSet = useMemo(() => new Set(existingProjectJobNos), [existingProjectJobNos]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    // Typing a search looks through every month; otherwise the chosen month applies.
    if (!q) return filterByMonth(orders, (row) => row.quoteDate, month);
    return orders.filter(
      (o) =>
        (o.jobNumber ?? "").toLowerCase().includes(q) ||
        o.docNo.toLowerCase().includes(q) ||
        o.customerName.toLowerCase().includes(q) ||
        o.projectName.toLowerCase().includes(q) ||
        (o.salesRepName ?? "").toLowerCase().includes(q),
    );
  }, [orders, query, month]);

  return (
    <div className="space-y-4">
      <MonthTabs
        dates={orders.map((row) => row.quoteDate)}
        value={month}
        onChange={setMonth}
        total={monthRows.reduce((sum, row) => sum + row.preVat, 0)}
        count={monthRows.length}
        breakdown={[
          {
            label: "ลงผลิต",
            tone: "good",
            count: monthRows.filter((row) => !row.isCancelled).length,
            amount: monthRows.filter((row) => !row.isCancelled).reduce((sum, row) => sum + row.preVat, 0),
          },
          {
            label: "ยกเลิก",
            tone: "bad",
            count: monthRows.filter((row) => row.isCancelled).length,
            amount: monthRows.filter((row) => row.isCancelled).reduce((sum, row) => sum + row.preVat, 0),
          },
        ]}
      />
      <Input
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="ค้นหาเลขที่ Job, เลขที่ใบเสนอราคา, ลูกค้า, ชื่อโครงการ..."
        className="max-w-sm"
      />

      <div className="overflow-x-auto rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="whitespace-nowrap">เลขที่ Job</TableHead>
              <TableHead className="whitespace-nowrap">วันที่</TableHead>
              <TableHead className="whitespace-nowrap">ลูกค้า</TableHead>
              <TableHead className="whitespace-nowrap">ชื่อโครงการ</TableHead>
              <TableHead className="whitespace-nowrap">พนักงานขาย</TableHead>
              <TableHead className="text-right whitespace-nowrap">ยอดรวม</TableHead>
              <TableHead className="whitespace-nowrap">สถานะ</TableHead>
              <TableHead className="whitespace-nowrap">จัดการ</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {filtered.length === 0 && (
              <TableRow>
                <TableCell colSpan={8} className="text-center text-muted-foreground">
                  {orders.length === 0 ? "ยังไม่มีใบเสนอราคาที่ลูกค้าตอบตกลง" : "ไม่พบรายการที่ค้นหา"}
                </TableCell>
              </TableRow>
            )}
            {filtered.map((o) => {
              const needsProjectFirst = !o.isCancelled && !!o.jobNumber && !projectJobNoSet.has(o.jobNumber);
              return (
              <TableRow key={o.id} className={o.isCancelled ? "opacity-60" : undefined}>
                <TableCell className="font-medium whitespace-nowrap">{o.jobNumber ?? "—"}</TableCell>
                <TableCell className="whitespace-nowrap">{new Date(o.quoteDate).toLocaleDateString("th-TH")}</TableCell>
                <TableCell className="whitespace-nowrap">{o.customerName}</TableCell>
                <TableCell className="whitespace-nowrap">{o.projectName}</TableCell>
                <TableCell className="whitespace-nowrap">{o.salesRepName ?? "—"}</TableCell>
                <TableCell className="text-right whitespace-nowrap">{formatTHB(o.total)}</TableCell>
                <TableCell>
                  {o.isCancelled ? (
                    <Badge variant="destructive">ยกเลิกแล้ว</Badge>
                  ) : needsProjectFirst ? (
                    <Badge variant="outline" className="border-amber-500 text-amber-600">
                      ยังไม่ได้บันทึก Project
                    </Badge>
                  ) : (
                    <Badge variant="secondary">ลูกค้าตอบตกลง</Badge>
                  )}
                </TableCell>
                <TableCell>
                  <div className="flex gap-1">
                    <Button
                      size="icon-sm"
                      variant="outline"
                      nativeButton={false}
                      render={<Link href={`/dashboard/quotations/view/${o.id}?from=production-orders`} />}
                      title="ดูใบเสนอราคา"
                    >
                      <Eye className="h-3.5 w-3.5" />
                    </Button>
                    {needsProjectFirst ? (
                      <Button
                        size="sm"
                        variant="outline"
                        className="border-emerald-500/50 bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500/20 dark:text-emerald-400"
                        nativeButton={false}
                        render={<Link href={`/dashboard/project-sales/new?fromQuotation=${o.id}`} />}
                        title="บันทึก Project ก่อนลงผลิต (ยังไม่ได้บันทึก)"
                      >
                        บันทึก Project
                      </Button>
                    ) : (
                      <>
                        {!o.isCancelled && o.jobNumber && (
                          // Project already saved (red) — opens it.
                          <Button
                            size="icon-sm"
                            variant="outline"
                            nativeButton={false}
                            render={<Link href={`/dashboard/project-sales/edit/${encodeURIComponent(o.jobNumber)}`} />}
                            title={`บันทึก Project แล้ว (${o.jobNumber}) — กดเพื่อดู`}
                            className="border-red-500/50 bg-red-500/10 text-red-600 hover:bg-red-500/20 dark:text-red-400"
                          >
                            <FolderCheck className="h-3.5 w-3.5" />
                          </Button>
                        )}
                      <Button
                        size="icon-sm"
                        variant="outline"
                        nativeButton={false}
                        render={<Link href={`/dashboard/quotations/production-orders/${o.id}`} />}
                        title="กรอกเลขที่ Job / รหัสสินค้า"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      </>
                    )}
                    {!o.isCancelled &&
                      (invoicesByQuotationId[o.id] ? (
                        // Invoice already issued (red) — opens it.
                        <Button
                          size="icon-sm"
                          variant="outline"
                          nativeButton={false}
                          render={<Link href={`/dashboard/billing-documents/invoice/view/${invoicesByQuotationId[o.id].id}`} />}
                          title={`ออกใบแจ้งหนี้แล้ว (${invoicesByQuotationId[o.id].docNo}) — กดเพื่อดู`}
                          className="border-red-500/50 bg-red-500/10 text-red-600 hover:bg-red-500/20 dark:text-red-400"
                        >
                          <FileOutput className="h-3.5 w-3.5" />
                        </Button>
                      ) : (
                        <Button
                          size="icon-sm"
                          variant="outline"
                          nativeButton={false}
                          render={
                            <Link
                              href={`/dashboard/billing-documents/invoice/new${o.jobNumber ? `?jobNo=${encodeURIComponent(o.jobNumber)}` : ""}`}
                            />
                          }
                          title="ออกใบแจ้งหนี้ (ยังไม่ได้ออก)"
                          className="border-emerald-500/50 bg-emerald-500/10 text-emerald-600 hover:bg-emerald-500/20 dark:text-emerald-400"
                        >
                          <FileOutput className="h-3.5 w-3.5" />
                        </Button>
                      ))}
                    <CancelButton order={o} />
                    <DeleteButton order={o} />
                  </div>
                </TableCell>
              </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
      <p className="text-sm text-muted-foreground">
        แสดง {filtered.length} จาก {orders.length} รายการ
      </p>
    </div>
  );
}
