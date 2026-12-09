"use client";

import { useMemo, useState, useTransition, useActionState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Package, Plus, Settings2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { NumberInput } from "@/components/ui/number-input";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { JobNoSelect } from "@/components/dashboard/job-no-select";
import { formatTHB } from "@/lib/format";
import { createPurchaseRequest, updatePurchaseRequest } from "./actions";
import { createSupplier } from "../suppliers/actions";
import type { Department, PurchaseRequest, StockProduct, Supplier, SupplierType } from "@/lib/types";
import type { JobLookupEntry } from "@/lib/data/reference";

const NONE_SUPPLIER = "__none__";

const SUPPLIER_TYPE_ITEMS: { value: SupplierType; label: string }[] = [
  { value: "ในประเทศ", label: "ในประเทศ" },
  { value: "ต่างประเทศ", label: "ต่างประเทศ" },
];

const initialState = { error: null as string | null, id: undefined as string | undefined };

// stockProductId is null for a manually-typed item with no catalog entry
// yet (e.g. "ไม้ PB 9 mm. สีขาว ขนาดตามแบบแนบ" — a real material never
// bought before) — a ใบขอซื้อ needs to name something before it exists in
// Stock Product, unlike every other document in this app that only ever
// picks from the existing catalog. Keyed by a local counter instead of
// stockProductId since multiple manual rows have no id to dedupe by.
interface SelectedItem {
  key: number;
  stockProductId: string | null;
  sku: string;
  name: string;
  unit: string;
  quantity: number;
  unitPrice: number;
  // Not editable in this form, but carried through unchanged so editing a
  // request never drops a line's own note or per-line supplier (older
  // requests may have them).
  note: string | null;
  supplierId: string | null;
}

let nextKey = 1;

// Either the รหัสสินค้า or ชื่อสินค้า cell for one row — both search the same
// Stock Product catalog (by sku or name, whichever the user is actually
// typing into), so a real item can be found by either field. Picking a
// suggestion fills sku/name/unit/stockProductId together regardless of
// which field triggered it; typing something with no match just stays a
// free-text item in whichever field(s) the user actually typed into (see
// SelectedItem's own comment on why that's needed at all).
function ItemSearchCell({
  item,
  field,
  stockProducts,
  onUpdate,
  placeholder,
  className,
}: {
  item: SelectedItem;
  field: "name" | "sku";
  stockProducts: StockProduct[];
  onUpdate: (patch: Partial<SelectedItem>) => void;
  placeholder: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const value = item[field];

  const suggestions = useMemo(() => {
    const q = value.trim().toLowerCase();
    if (!q) return [];
    return stockProducts
      .filter((p) => (p.sku ?? "").toLowerCase().includes(q) || p.name.toLowerCase().includes(q))
      .slice(0, 8);
  }, [value, stockProducts]);

  return (
    <div className="relative min-w-[140px]">
      <Input
        value={value}
        onChange={(e) => {
          // Editing either field by hand detaches this row from whatever
          // catalog entry it was matched to — the OTHER field's own typed
          // text is left alone, so someone can type a custom name and a
          // custom code independently for a real free-text item.
          onUpdate({ [field]: e.target.value, stockProductId: null } as Partial<SelectedItem>);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        placeholder={placeholder}
        autoComplete="off"
        className={className}
      />
      {open && suggestions.length > 0 && (
        <ul className="absolute z-10 mt-1 w-64 overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-md">
          {suggestions.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                className="block w-full px-2.5 py-1.5 text-left text-sm hover:bg-accent hover:text-accent-foreground"
                onMouseDown={(e) => {
                  e.preventDefault();
                  onUpdate({ name: p.name, sku: p.sku ?? "", unit: p.unit, stockProductId: p.id });
                  setOpen(false);
                }}
              >
                {p.sku ?? "—"} — {p.name}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function PurchaseRequestForm({
  departments,
  stockProducts,
  suppliers,
  jobNoSuggestions,
  jobNoLookup,
  mode = "create",
  requestId,
  initialData,
  canAddSupplier = false,
}: {
  departments: Department[];
  stockProducts: StockProduct[];
  suppliers: Supplier[];
  jobNoSuggestions: string[];
  jobNoLookup: Record<string, JobLookupEntry>;
  mode?: "create" | "edit";
  requestId?: string;
  initialData?: PurchaseRequest;
  // Owner/manager (suppliers_write) and the support team (suppliers_insert_support) may add suppliers.
  canAddSupplier?: boolean;
}) {
  const router = useRouter();
  // Suppliers added from this form show up in the dropdown straight away,
  // without waiting for the page to reload with the refreshed list.
  const [addedSuppliers, setAddedSuppliers] = useState<Supplier[]>([]);
  const supplierList = useMemo(
    () => [...suppliers, ...addedSuppliers.filter((a) => !suppliers.some((s) => s.id === a.id))],
    [suppliers, addedSuppliers],
  );
  const [addingSupplier, setAddingSupplier] = useState(false);
  const [newSupplier, setNewSupplier] = useState({
    name: "",
    address: "",
    taxId: "",
    branch: "",
    supplierType: "ในประเทศ" as SupplierType,
  });
  const [supplierError, setSupplierError] = useState<string | null>(null);
  const [savingSupplier, startSavingSupplier] = useTransition();

  function handleSaveSupplier() {
    const name = newSupplier.name.trim();
    if (!name) {
      setSupplierError("กรุณากรอกชื่อผู้จำหน่าย");
      return;
    }
    setSupplierError(null);
    startSavingSupplier(async () => {
      const fd = new FormData();
      fd.set("name", name);
      fd.set("address", newSupplier.address.trim());
      fd.set("tax_id", newSupplier.taxId.trim());
      fd.set("branch", newSupplier.branch.trim());
      fd.set("supplier_type", newSupplier.supplierType);
      const result = await createSupplier(fd);
      if (result.error || !result.id) {
        setSupplierError(result.error ?? "บันทึกผู้จำหน่ายไม่สำเร็จ");
        return;
      }
      setAddedSuppliers((prev) => [
        ...prev,
        {
          id: result.id,
          name,
          address: newSupplier.address.trim() || null,
          taxId: newSupplier.taxId.trim() || null,
          branch: newSupplier.branch.trim() || null,
          supplierType: newSupplier.supplierType,
          createdAt: new Date().toISOString(),
        },
      ]);
      setSupplierId(result.id);
      setNewSupplier({ name: "", address: "", taxId: "", branch: "", supplierType: "ในประเทศ" });
      setAddingSupplier(false);
    });
  }
  const [jobNo, setJobNo] = useState(initialData?.jobNo ?? "");
  const [projectName, setProjectName] = useState(initialData?.projectName ?? "");
  const [supplierId, setSupplierId] = useState(initialData?.supplierId ?? "");
  const [items, setItems] = useState<SelectedItem[]>(() =>
    (initialData?.items ?? []).map((it) => ({
      key: nextKey++,
      stockProductId: it.stockProductId,
      sku: it.productSku ?? "",
      name: it.productName,
      unit: it.unit,
      quantity: it.quantity,
      unitPrice: it.unitPrice,
      note: it.note,
      supplierId: it.supplierId,
    })),
  );
  const [, startTransition] = useTransition();

  const [state, formAction, pending] = useActionState(async (_prev: typeof initialState, formData: FormData) => {
    if (mode === "edit" && requestId) {
      const result = await updatePurchaseRequest(requestId, formData);
      if (!result.error) router.push(`/dashboard/purchase-requests/view/${requestId}`);
      return { error: result.error, id: requestId };
    }
    const result = await createPurchaseRequest(formData);
    if (!result.error && result.id) {
      router.push(`/dashboard/purchase-requests/view/${result.id}`);
    }
    return { error: result.error, id: result.id };
  }, initialState);

  function handleJobNoChange(value: string) {
    setJobNo(value);
    const match = jobNoLookup[value];
    if (match) setProjectName(match.projectName);
  }

  // A blank row the user fills in directly (name/quantity/price all inline)
  // — no separate search-then-add step. Typing a name still suggests
  // existing Stock Product entries via ItemNameCell, exactly like before;
  // this just changes how a row gets created in the first place.
  function addBlankItem() {
    setItems((prev) => [
      ...prev,
      { key: nextKey++, stockProductId: null, sku: "", name: "", unit: "ชิ้น", quantity: 1, unitPrice: 0, note: null, supplierId: null },
    ]);
  }

  function updateItem(key: number, patch: Partial<SelectedItem>) {
    setItems((prev) => prev.map((it) => (it.key === key ? { ...it, ...patch } : it)));
  }

  function removeItem(key: number) {
    setItems((prev) => prev.filter((it) => it.key !== key));
  }

  const grandTotal = items.reduce((sum, it) => sum + it.quantity * it.unitPrice, 0);

  return (
    <form
      action={formAction}
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        const fd = new FormData(e.currentTarget);
        for (const it of items) {
          fd.append("item_product_id", it.stockProductId ?? "");
          fd.append("item_name", it.name);
          fd.append("item_sku", it.sku);
          fd.append("item_unit", it.unit);
          fd.append("item_quantity", String(it.quantity));
          fd.append("item_unit_price", String(it.unitPrice));
          fd.append("item_note", it.note ?? "");
          fd.append("item_supplier_id", it.supplierId ?? "");
        }
        startTransition(() => formAction(fd));
      }}
      className="grid grid-cols-1 gap-6 lg:grid-cols-2"
    >
      {/* Left column */}
      <div className="space-y-4">
        {state.error && <p className="rounded-md bg-destructive/10 p-3 text-sm text-destructive">{state.error}</p>}

        {mode === "edit" && initialData?.hasPurchaseOrder && (
          <p className="rounded-md bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-400">
            ออกใบสั่งซื้อจากใบนี้ไปแล้ว — การแก้ไขใบขอซื้อจะไม่เปลี่ยนใบสั่งซื้อ ถ้าต้องการให้ตรงกันให้แก้ใบสั่งซื้อด้วย
          </p>
        )}

        {mode === "edit" && initialData && !initialData.hasPurchaseOrder && initialData.status !== "รออนุมัติ" && (
          <p className="rounded-md bg-amber-500/10 p-3 text-sm text-amber-700 dark:text-amber-400">
            ใบนี้อยู่ในสถานะ &quot;{initialData.status}&quot; — เมื่อบันทึกการแก้ไข จะกลับไปเป็น &quot;รออนุมัติ&quot; และต้องอนุมัติใหม่อีกครั้ง
          </p>
        )}

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="department_id">ฝ่าย/แผนก</Label>
            <Link
              href="/dashboard/stock-requisition/departments"
              className="flex items-center gap-1 text-xs text-muted-foreground underline underline-offset-2"
            >
              <Settings2 className="h-3 w-3" />
              จัดการ
            </Link>
          </div>
          <Select
            name="department_id"
            required
            defaultValue={initialData?.departmentId ?? undefined}
            items={departments.map((d) => ({ value: d.id, label: d.name }))}
          >
            <SelectTrigger id="department_id" className="w-full">
              <SelectValue placeholder="— เลือกแผนก —" />
            </SelectTrigger>
            <SelectContent>
              {departments.map((d) => (
                <SelectItem key={d.id} value={d.id}>
                  {d.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="space-y-2 rounded-lg border p-3">
          <Label>PROJECT</Label>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <Label className="text-[10px] text-muted-foreground">เลข JOB</Label>
              <input type="hidden" name="job_no" value={jobNo} />
              <JobNoSelect id="job_no" value={jobNo} onChange={handleJobNoChange} jobNos={jobNoSuggestions} />
            </div>
            <div className="space-y-1">
              <Label className="text-[10px] text-muted-foreground">ชื่อโครงการ</Label>
              <Input
                name="project_name"
                value={projectName}
                onChange={(e) => setProjectName(e.target.value)}
                placeholder="ชื่อโครงการ"
              />
            </div>
          </div>
        </div>

        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label htmlFor="supplier_id">ผู้จำหน่าย</Label>
            <div className="flex items-center gap-3">
              {canAddSupplier && (
                <button
                  type="button"
                  onClick={() => setAddingSupplier((v) => !v)}
                  className="flex items-center gap-1 text-xs text-muted-foreground underline underline-offset-2"
                >
                  <Plus className="h-3 w-3" />
                  เพิ่มผู้จำหน่าย
                </button>
              )}
              <Link
                href="/dashboard/suppliers"
                className="flex items-center gap-1 text-xs text-muted-foreground underline underline-offset-2"
              >
                <Settings2 className="h-3 w-3" />
                จัดการ
              </Link>
            </div>
          </div>
          <input type="hidden" name="supplier_id" value={supplierId} />
          <Select
            value={supplierId || NONE_SUPPLIER}
            onValueChange={(v) => setSupplierId(v === NONE_SUPPLIER ? "" : (v ?? ""))}
            items={[{ value: NONE_SUPPLIER, label: "— ไม่ระบุ —" }, ...supplierList.map((s) => ({ value: s.id, label: s.name }))]}
          >
            <SelectTrigger id="supplier_id" className="w-full">
              <SelectValue placeholder="— ไม่ระบุ —" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={NONE_SUPPLIER}>— ไม่ระบุ —</SelectItem>
              {supplierList.map((s) => (
                <SelectItem key={s.id} value={s.id}>
                  {s.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {/* Quick add: saves a new supplier straight to the supplier list and
              picks it for this request. Plain inputs (no names) so nothing here
              is submitted with the request itself. */}
          {addingSupplier && canAddSupplier && (
            <div className="space-y-2 rounded-lg border p-3">
              <p className="text-sm font-medium">เพิ่มผู้จำหน่ายใหม่</p>
              <div className="grid gap-2 sm:grid-cols-2">
                <Input
                  placeholder="ชื่อผู้จำหน่าย *"
                  value={newSupplier.name}
                  onChange={(e) => setNewSupplier((s) => ({ ...s, name: e.target.value }))}
                  disabled={savingSupplier}
                />
                <Input
                  placeholder="เลขประจำตัวผู้เสียภาษี (ถ้ามี)"
                  value={newSupplier.taxId}
                  onChange={(e) => setNewSupplier((s) => ({ ...s, taxId: e.target.value }))}
                  disabled={savingSupplier}
                />
                <Input
                  placeholder="ที่อยู่ (ถ้ามี)"
                  value={newSupplier.address}
                  onChange={(e) => setNewSupplier((s) => ({ ...s, address: e.target.value }))}
                  disabled={savingSupplier}
                />
                <Input
                  placeholder="สำนักงาน/สาขา (ถ้ามี)"
                  value={newSupplier.branch}
                  onChange={(e) => setNewSupplier((s) => ({ ...s, branch: e.target.value }))}
                  disabled={savingSupplier}
                />
              </div>
              <Select
                value={newSupplier.supplierType}
                onValueChange={(v) => setNewSupplier((s) => ({ ...s, supplierType: (v as SupplierType) ?? "ในประเทศ" }))}
                items={SUPPLIER_TYPE_ITEMS}
              >
                <SelectTrigger className="w-[160px]" disabled={savingSupplier}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {SUPPLIER_TYPE_ITEMS.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {supplierError && <p className="text-sm text-destructive">{supplierError}</p>}
              <div className="flex gap-2">
                <Button type="button" size="sm" onClick={handleSaveSupplier} disabled={savingSupplier}>
                  {savingSupplier ? "กำลังบันทึก..." : "บันทึกผู้จำหน่าย"}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    setAddingSupplier(false);
                    setSupplierError(null);
                  }}
                  disabled={savingSupplier}
                >
                  ยกเลิก
                </Button>
              </div>
            </div>
          )}
        </div>

        <div className="space-y-2">
          <Label htmlFor="purpose">เหตุผล / วัตถุประสงค์การขอซื้อ</Label>
          <Textarea
            id="purpose"
            name="purpose"
            placeholder="เช่น สต็อกใกล้หมด, งานลูกค้าด่วน..."
            defaultValue={initialData?.purpose ?? undefined}
          />
        </div>

        <div className="space-y-2">
          <Label htmlFor="note">หมายเหตุ / รายละเอียดส่วนประกอบอื่นๆ</Label>
          <Textarea id="note" name="note" placeholder="ข้อมูลเพิ่มเติม..." defaultValue={initialData?.note ?? undefined} />
        </div>
      </div>

      {/* Right column */}
      <div className="space-y-4">
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <Label>รายการที่ขอซื้อ</Label>
            <Button type="button" variant="outline" size="sm" onClick={addBlankItem}>
              <Plus className="h-4 w-4" />
              เพิ่มรายการ
            </Button>
          </div>
          {items.length === 0 ? (
            <div className="rounded-lg border border-dashed p-8 text-center">
              <Package className="mx-auto h-8 w-8 text-muted-foreground" />
              <p className="mt-2 text-sm text-muted-foreground">ยังไม่มีรายการสินค้า</p>
              <p className="text-xs text-muted-foreground">กด &quot;เพิ่มรายการ&quot; ด้านบนเพื่อเริ่มกรอก</p>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="whitespace-nowrap">รหัสสินค้า</TableHead>
                    <TableHead className="whitespace-nowrap">ชื่อสินค้า</TableHead>
                    <TableHead className="whitespace-nowrap">จำนวน</TableHead>
                    <TableHead className="whitespace-nowrap">ราคา/หน่วย</TableHead>
                    <TableHead className="whitespace-nowrap text-right">ราคารวม</TableHead>
                    <TableHead />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map((it) => (
                    <TableRow
                      key={it.key}
                      onKeyDown={(e) => {
                        // Enter inside any item-row field would otherwise
                        // submit the whole ใบขอซื้อ (the browser's default
                        // for a text input inside a <form>) — treat it as
                        // "add another item" instead, matching how filling
                        // in one line and moving to the next actually works
                        // in a spreadsheet-like list like this one.
                        if (e.key === "Enter") {
                          e.preventDefault();
                          addBlankItem();
                        }
                      }}
                    >
                      <TableCell>
                        <ItemSearchCell
                          item={it}
                          field="sku"
                          stockProducts={stockProducts}
                          onUpdate={(patch) => updateItem(it.key, patch)}
                          placeholder="รหัสสินค้า"
                          className="text-sm"
                        />
                      </TableCell>
                      <TableCell>
                        <ItemSearchCell
                          item={it}
                          field="name"
                          stockProducts={stockProducts}
                          onUpdate={(patch) => updateItem(it.key, patch)}
                          placeholder="ชื่อสินค้า"
                          className="text-sm font-medium"
                        />
                      </TableCell>
                      <TableCell>
                        <div className="flex items-center gap-1">
                          <NumberInput
                            min={0.01}
                            step={0.01}
                            value={it.quantity}
                            onChange={(v) => updateItem(it.key, { quantity: Number(v) })}
                            className="w-20"
                          />
                          <Input
                            value={it.unit}
                            onChange={(e) => updateItem(it.key, { unit: e.target.value })}
                            className="w-14 px-1 text-xs"
                          />
                        </div>
                      </TableCell>
                      <TableCell>
                        <NumberInput
                          min={0}
                          step={0.01}
                          value={it.unitPrice}
                          onChange={(v) => updateItem(it.key, { unitPrice: Number(v) })}
                          className="w-24"
                        />
                      </TableCell>
                      <TableCell className="text-right whitespace-nowrap">{formatTHB(it.quantity * it.unitPrice)}</TableCell>
                      <TableCell>
                        <Button type="button" variant="outline" size="icon-sm" onClick={() => removeItem(it.key)}>
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </div>

        {items.length > 0 && (
          <div className="rounded-lg border p-3 text-sm">
            <p className="text-muted-foreground">มูลค่ารวมโดยประมาณ</p>
            <p className="text-lg font-semibold">{formatTHB(grandTotal)}</p>
          </div>
        )}

        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => router.push(mode === "edit" && requestId ? `/dashboard/purchase-requests/view/${requestId}` : "/dashboard/purchase-requests")}
          >
            ยกเลิก
          </Button>
          <Button type="submit" disabled={pending}>
            {pending ? "กำลังบันทึก..." : mode === "edit" ? "บันทึกการแก้ไข" : "ส่งใบขอซื้อ"}
          </Button>
        </div>
      </div>
    </form>
  );
}
