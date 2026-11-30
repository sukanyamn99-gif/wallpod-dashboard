import type { CostBucket } from "@/lib/job-cost-buckets";

export type CustomerType =
  | "Owner"
  | "Designer"
  | "Turnkey"
  | "Contractor"
  | "Corporate"
  | "Dealer"
  | "School";

export type StagePercent = 0 | 10 | 30 | 50 | 100;

export const STAGE_LABELS: Record<StagePercent, string> = {
  0: "ไม่สำเร็จ",
  10: "นำเสนอ",
  30: "ใบเสนอราคา",
  50: "เจรจาต่อรอง",
  100: "ปิดการขาย",
};

export type Stage = "นำเสนอ" | "ใบเสนอราคา" | "เจรจาต่อรอง" | "ปิดการขาย" | "ไม่สำเร็จ";

export const STAGE_PERCENT_BY_STAGE: Record<Stage, StagePercent> = {
  "นำเสนอ": 10,
  "ใบเสนอราคา": 30,
  "เจรจาต่อรอง": 50,
  "ปิดการขาย": 100,
  "ไม่สำเร็จ": 0,
};

export type ProjectType =
  | "ออฟฟิศ"
  | "โรงแรม"
  | "โรงเรียน"
  | "โรงพยาบาล"
  | "บ้าน"
  | "คอนโด"
  | "ห้องซ้อมดนตรี"
  | "อื่นๆ";

// Was a fixed union; now a managed list (see product_categories table /
// getProductCategories()), so this stays a plain string alias to avoid
// touching every existing ProductCategory-typed field across the app.
export type ProductCategory = string;

// "ชำระมาแล้ว N%" for any N — see src/lib/payment-status.ts.
export type PaymentStatus = "เก็บเงินเรียบร้อย" | "รอชำระเงิน" | `ชำระมาแล้ว ${number}%`;

// "เก็บเงินงวดสุดท้าย" was removed from selectable options (still allowed by
// the DB check constraint so the handful of existing jobs already carrying
// it aren't broken — see the fallback rendering in project-sale-form.tsx).
export type ProductionStatus =
  | "รอเงินมัดจำ"
  | "รออนุมัติแบบ"
  | "ทำแบบผลิต (Cutting)"
  | "เบิกแผ่น"
  | "กำลังผลิต"
  | "ผลิตเสร็จ"
  | "ส่งของแล้ว"
  | "ติดตั้งเสร็จ"
  | "รอใบส่งมอบ"
  | "จบงาน";

export const PRODUCTION_STATUSES: ProductionStatus[] = [
  "รอเงินมัดจำ",
  "รออนุมัติแบบ",
  "ทำแบบผลิต (Cutting)",
  "เบิกแผ่น",
  "กำลังผลิต",
  "ผลิตเสร็จ",
  "ส่งของแล้ว",
  "ติดตั้งเสร็จ",
  "รอใบส่งมอบ",
  "จบงาน",
];

export type Role =
  | "owner"
  | "manager"
  | "sales"
  | "design"
  | "support_sale"
  | "account"
  | "foreman"
  | "production"
  // อ่านอย่างเดียว: sees what the owner sees, changes nothing. The app treats
  // this account as an owner for viewing (see getCurrentProfile) and the
  // database refuses every write (migration 111).
  | "viewer";

export const ROLE_LABELS: Record<Role, string> = {
  owner: "เจ้าของกิจการ",
  manager: "ผู้จัดการ",
  sales: "Sales",
  design: "Designer",
  support_sale: "ทีม Support",
  account: "ธุรการบัญชี",
  foreman: "หัวหน้าช่าง",
  production: "ฝ่ายผลิต",
  viewer: "อ่านอย่างเดียว",
};

export interface Profile {
  id: string;
  full_name: string;
  role: Role;
  sales_rep_id: string | null;
  department: string | null;
  active: boolean;
  // True for a อ่านอย่างเดียว account, whose role above is reported as "owner"
  // so every page shows it as it would to the owner.
  readOnly?: boolean;
}

export interface LoginLogEntry {
  id: string;
  profileId: string | null;
  fullNameSnapshot: string;
  email: string | null;
  loggedInAt: string;
}

export interface ActivityLogEntry {
  id: string;
  actorId: string | null;
  actorNameSnapshot: string;
  action: string;
  entityLabel: string | null;
  createdAt: string;
}

export interface UserAccount {
  id: string;
  fullName: string;
  email: string | null;
  role: Role;
  department: string | null;
  active: boolean;
  createdAt: string;
}

export interface SalesRep {
  id: string;
  name: string;
  active: boolean;
}

export interface Customer {
  id: string;
  name: string;
  customer_type: CustomerType;
  contactPerson: string | null;
  address: string | null;
  phone: string | null;
  taxId: string | null;
  customerCode: string | null;
}

// Customer, joined against quotations by name (quotations has no
// customer_id FK — see syncCustomerContactInfo) — used only by the
// Customers page's accepted/not-accepted filter.
export interface CustomerWithQuotationStatus extends Customer {
  hasAcceptedQuotation: boolean;
}

export interface Project {
  id: string;
  job_no: string | null;
  project_date: string;
  customer_id: string;
  customer_name: string;
  project_name: string;
  sales_rep_id: string;
  sales_rep_name: string;
  customer_type: CustomerType;
  stage_percent: StagePercent;
  production_status: string | null;
  pre_vat: number;
  vat: number;
  total: number;
  // null = no payment recorded yet (never "closed"); 0 = fully collected
  // (last installment's receipt filled in) — same outstanding_amount value
  // already stored per installment by project-sales' save logic.
  outstanding: number | null;
  items: { category: ProductCategory; amount: number }[];
}

export interface SaleReport {
  id: string;
  sales_rep_id: string;
  sales_rep_name: string;
  customer_name: string;
  project_name: string | null;
  customer_type: CustomerType;
  project_type: ProjectType;
  stage: Stage;
  stage_percent: StagePercent;
  est_value: number;
  location_text: string | null;
  next_action: string | null;
  note: string | null;
  phone: string | null;
  contact_name: string | null;
  image_paths: string[];
  created_at: string;
  visit_date: string;
}

// One sales rep's ค่าน้ำมัน for one calendar month — see
// src/lib/fuel-allowance.ts for the tier table this is computed from.
export interface FuelAllowanceRow {
  salesRepName: string;
  visitCount: number;
  salesAmount: number;
  fuelAmount: number;
  // The individual visits/jobs behind visitCount/salesAmount, sorted by
  // date — lets the UI show exactly which customer/date and which job made
  // up the totals, not just the aggregate numbers.
  visits: {
    customerName: string;
    date: string;
    // Straight from the Sale Report entry itself (sales_leads) — no lookup
    // needed, unlike ยอดขาย which draws from a different source table.
    projectName: string | null;
    estValue: number;
    stage: string;
    contactName: string | null;
    phone: string | null;
  }[];
  sales: {
    jobNo: string | null;
    projectName: string;
    date: string;
    amount: number;
  }[];
}

export interface SaleReportChangeLog {
  id: string;
  action: "update" | "delete";
  salesRepName: string;
  customerName: string;
  changedByName: string;
  stageBefore: Stage;
  estValueBefore: number;
  createdAt: string;
}

// เอกสารข้อมูล — a catalog/document library entry staff can browse/download.
export interface DataDocument {
  id: string;
  title: string;
  category: string;
  filePath: string;
  fileType: string;
  fileSizeBytes: number;
  thumbnailPath: string | null;
  createdAt: string;
}

export interface StockProduct {
  id: string;
  sku: string | null;
  name: string;
  category: ProductCategory | null;
  color: string | null;
  size: string | null;
  thickness: string | null;
  location: string | null;
  note: string | null;
  unit: string;
  quantityOnHand: number;
  reorderPoint: number;
  unitCost: number;
  sellingPrice: number | null;
  imagePath: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StockMovement {
  id: string;
  stockProductId: string;
  movementType: "in" | "out";
  quantity: number;
  note: string | null;
  createdByName: string;
  createdAt: string;
  balanceBefore: number | null;
  balanceAfter: number | null;
  referenceNo: string | null;
  productSku: string | null;
  productName: string;
  unit: string;
}

export interface StockProductLot {
  id: string;
  stockProductId: string;
  quantityReceived: number;
  quantityRemaining: number;
  unitCost: number;
  referenceNo: string | null;
  receivedAt: string;
  note: string | null;
}

// A fully separate system from StockProduct (raw materials) — finished
// goods produced from a JOB, received in freely (quantity + cost typed
// directly, not derived from raw-material requisitions), and withdrawn
// automatically when a ใบกำกับภาษี (tax invoice) is issued.
export interface FinishedGood {
  id: string;
  // Auto-generated on create (KW0001, KW0002, ...) — never user-typed,
  // unlike StockProduct.sku which stays manual.
  sku: string;
  jobNo: string | null;
  name: string;
  thickness: string | null;
  size: string | null;
  color: string | null;
  quantityOnHand: number;
  unitCost: number;
  createdAt: string;
  updatedAt: string;
}

export interface FinishedGoodMovement {
  id: string;
  finishedGoodId: string;
  movementType: "in" | "out";
  quantity: number;
  balanceBefore: number | null;
  balanceAfter: number | null;
  referenceNo: string | null;
  note: string | null;
  createdAt: string;
}

export interface DeadStockItem extends StockProduct {
  lastActivityAt: string;
  neverMoved: boolean;
  daysIdle: number;
}

export interface StockDashboardData {
  skuCount: number;
  totalStockValue: number;
  lowStockCount: number;
  categoryBreakdown: { category: string; value: number; count: number }[];
  lowStockItems: StockProduct[];
  deadStockCount: number;
  deadStockValue: number;
  deadStockItems: DeadStockItem[];
}

export interface SalesDashboardData {
  totalPipelineValue: number;
  totalProjectsCount: number;
  closedProjectsCount: number;
  openProjectsCount: number;
  closedThisMonthValue: number;
  pipelineByStage: { stage: StagePercent; label: string; value: number; count: number }[];
  customerTypeBreakdown: { type: CustomerType; value: number; count: number }[];
  categoryBreakdown: { category: ProductCategory; value: number; count: number }[];
  salesRepPerformance: { salesRepId: string; salesRepName: string; totalValue: number; closedValue: number; projectCount: number }[];
  monthlySales: { monthLabel: string; value: number; count: number }[];
  repMonthlyPerformance: {
    months: string[];
    rows: { salesRepId: string; salesRepName: string; values: number[]; total: number }[];
  };
}

export interface Department {
  id: string;
  name: string;
  createdAt: string;
}

export type RequisitionPurpose = "production" | "sample";

export const REQUISITION_PURPOSE_LABELS: Record<RequisitionPurpose, string> = {
  production: "เบิกเพื่อผลิต",
  sample: "เบิกทำตัวอย่าง",
};

export interface StockRequisitionItem {
  id: string;
  stockProductId: string | null;
  productName: string;
  productSku: string | null;
  quantity: number;
  unit: string;
  unitCost: number;
  // Which Project Sales cost column this line counts toward.
  costBucket: "material" | "glue";
  // True when unitCost is a live fallback (the product's current cost)
  // rather than the real snapshot taken at withdrawal time — requisitions
  // submitted before that snapshot existed (migration_038).
  isEstimatedCost: boolean;
}

export interface StockRequisition {
  id: string;
  docNo: string;
  departmentId: string | null;
  departmentName: string | null;
  requestedById: string | null;
  requestedByName: string;
  jobNo: string | null;
  projectName: string | null;
  purpose: RequisitionPurpose;
  customerName: string | null;
  note: string | null;
  status: string;
  createdAt: string;
  // Sum of quantity × unitCost across every item — same formula the detail/
  // print views already compute client-side from `items`, precomputed
  // server-side here so the list can show it without fetching every item.
  totalValue: number;
  items: StockRequisitionItem[];
}

export type SupplierType = "ในประเทศ" | "ต่างประเทศ";

export interface Supplier {
  id: string;
  name: string;
  address: string | null;
  taxId: string | null;
  branch: string | null;
  supplierType: SupplierType;
  createdAt: string;
}

export interface GoodsReceiptItem {
  id: string;
  stockProductId: string | null;
  productName: string;
  productSku: string | null;
  quantity: number;
  unit: string;
  unitCost: number;
}

export type GoodsReceiptPaymentStatus = "จ่ายแล้ว" | "ยังไม่จ่าย";

export interface GoodsReceipt {
  id: string;
  docNo: string;
  supplierId: string | null;
  supplierName: string | null;
  receivedById: string | null;
  receivedByName: string;
  referenceNo: string | null;
  note: string | null;
  createdAt: string;
  paymentStatus: GoodsReceiptPaymentStatus;
  paidDate: string | null;
  items: GoodsReceiptItem[];
}

// เอกสารซื้อ: ใบขอซื้อ (PurchaseRequest) → ใบสั่งซื้อ (PurchaseOrder) →
// ใบรับสินค้า (PurchaseOrderReceipt) — a separate document chain from the
// existing ad-hoc GoodsReceipt above, specifically for receiving against a
// purchase order.
export type PurchaseRequestStatus = "รออนุมัติ" | "อนุมัติ" | "ไม่อนุมัติ";

export interface PurchaseRequestItem {
  id: string;
  stockProductId: string | null;
  productName: string;
  productSku: string | null;
  unit: string;
  quantity: number;
  note: string | null;
  // The requester's own suggested supplier/price for this line — matches
  // the real paper ใบขอซื้อ form, where these are already known/suggested
  // at request time (job-specific material, not generic office supplies).
  // A ใบสั่งซื้อ created from this request can use these as a starting
  // point, but they're not binding the way a PO's own price is.
  supplierId: string | null;
  supplierName: string | null;
  unitPrice: number;
}

export interface PurchaseRequest {
  id: string;
  docNo: string;
  requestDate: string;
  requestedById: string | null;
  requestedByName: string;
  departmentId: string | null;
  departmentName: string | null;
  purpose: string | null;
  status: PurchaseRequestStatus;
  approvedByName: string | null;
  approvedAt: string | null;
  note: string | null;
  createdAt: string;
  jobNo: string | null;
  projectName: string | null;
  // Header-level ผู้จำหน่าย — one supplier for the whole document, distinct
  // from each PurchaseRequestItem's own per-line supplierId/supplierName.
  supplierId: string | null;
  supplierName: string | null;
  // True once a ใบสั่งซื้อ has been created from this request — that PO copied
  // the items, so the request can no longer be edited.
  hasPurchaseOrder: boolean;
  items: PurchaseRequestItem[];
}

export interface PurchaseOrderItem {
  id: string;
  stockProductId: string | null;
  productName: string;
  productSku: string | null;
  unit: string;
  quantity: number;
  unitPrice: number;
  // Sum of every purchase_order_receipt_items row referencing this line,
  // computed on read (not stored) — same "derive, don't sync" convention as
  // this app's other running-total fields (e.g. AR aging, GP margins).
  receivedQuantity: number;
}

export type PurchaseOrderReceivingStatus = "รอรับสินค้า" | "รับบางส่วน" | "รับครบแล้ว";

export interface PurchaseOrder {
  id: string;
  docNo: string;
  requestId: string;
  requestDocNo: string;
  supplierId: string | null;
  supplierName: string | null;
  supplierAddress: string | null;
  supplierTaxId: string | null;
  supplierBranch: string | null;
  orderDate: string;
  orderedById: string | null;
  orderedByName: string;
  expectedDate: string | null;
  note: string | null;
  createdAt: string;
  items: PurchaseOrderItem[];
  totalAmount: number;
  receivingStatus: PurchaseOrderReceivingStatus;
  // Print-related fields — dueDate is derived (orderDate + creditDays), not
  // stored, same "derive, don't sync" convention as receivedQuantity above.
  creditDays: number;
  dueDate: string;
  discountAmount: number;
  whtPercent: number;
}

export interface PurchaseOrderReceiptItem {
  id: string;
  orderItemId: string | null;
  stockProductId: string | null;
  productName: string;
  productSku: string | null;
  unit: string;
  quantity: number;
  unitCost: number;
}

export interface PurchaseOrderReceipt {
  id: string;
  docNo: string;
  orderId: string;
  orderDocNo: string;
  supplierName: string | null;
  supplierAddress: string | null;
  supplierTaxId: string | null;
  supplierBranch: string | null;
  receiptDate: string;
  receivedById: string | null;
  receivedByName: string;
  note: string | null;
  createdAt: string;
  items: PurchaseOrderReceiptItem[];
}

export type WhtFormType = "ภ.ง.ด.1" | "ภ.ง.ด.2" | "ภ.ง.ด.3" | "ภ.ง.ด.53";

// The 6 standardized income-type categories on the official ใบหัก ณ ที่จ่าย
// form (มาตรา 50 ทวิ) — "4a"/"4b" stand in for 4(ก)/4(ข), which the DB check
// constraint can't store as literal parenthesized text.
export type WhtIncomeType = "1" | "2" | "3" | "4a" | "4b" | "5" | "6";

export interface PaymentVoucherLedgerLine {
  id: string;
  accountCode: string | null;
  description: string | null;
  debit: number;
  credit: number;
}

// One JOB's share of a payment voucher's amount — a voucher can be split
// across several JOBs, and job cost reports follow these rows (not the
// voucher's single jobNo, which is just the first/primary job for display).
export interface PaymentVoucherJobAllocation {
  jobNo: string;
  amount: number;
}

// One withholding rate on a payment voucher: the part of the payment the tax
// is worked out on (base), the rate, and the tax withheld at it. Only saved
// when a voucher withholds at more than one rate; otherwise whtRate/whtAmount
// say it all.
export interface WhtLine {
  rate: number;
  base: number;
  amount: number;
}

export interface PaymentVoucher {
  id: string;
  docNo: string;
  voucherDate: string;
  payeeName: string;
  category: string | null;
  amount: number;
  paymentMethod: string | null;
  referenceNo: string | null;
  note: string | null;
  recordedById: string | null;
  recordedByName: string;
  createdAt: string;
  whtCertNo: string | null;
  description: string | null;
  whtRate: number | null;
  whtFormType: WhtFormType | null;
  whtAmount: number;
  // Set (2 or more entries) when the voucher withholds at several rates;
  // whtAmount is then their total and whtRate is null.
  whtLines?: WhtLine[];
  socialSecurityAmount: number;
  bankName: string | null;
  bankAccountNo: string | null;
  bankTransferDate: string | null;
  jobNo: string | null;
  // Cost attribution per JOB; amounts sum to `amount`. Empty = not tied to
  // any JOB.
  jobAllocations: PaymentVoucherJobAllocation[];
  // Which Project Sales cost column the voucher's job cost counts toward;
  // null = sort by the free-text category (vouchers saved before this).
  costBucket: CostBucket | null;
  // The voucher amount includes 7% VAT — job cost then counts each
  // allocation divided by 1.07 (see jobCostAmount in lib/payment-voucher-jobs).
  vatIncluded: boolean;
  payeeTaxId: string | null;
  payeeAddress: string | null;
  incomeType: WhtIncomeType;
  ledgerLines: PaymentVoucherLedgerLine[];
}

export type WhtCertificateSource = "payment_voucher" | "petty_cash";

// Unified shape for ใบหัก ณ ที่จ่าย regardless of which table the underlying
// withholding transaction lives in (Payment Voucher or Petty Cash) — lets
// the certificates list/print view work against one row type instead of
// branching on source everywhere. `date`/`payeeName` are the two fields
// that differ by column name between the two sources (voucherDate/payeeName
// vs. transactionDate/billerName).
export interface WhtCertificateRow {
  id: string;
  source: WhtCertificateSource;
  docNo: string;
  date: string;
  payeeName: string;
  amount: number;
  description: string | null;
  whtCertNo: string | null;
  whtRate: number | null;
  whtFormType: WhtFormType | null;
  whtAmount: number;
  // Several withholding rates on one certificate (see PaymentVoucher.whtLines).
  whtLines?: WhtLine[];
  payeeTaxId: string | null;
  payeeAddress: string | null;
  incomeType: WhtIncomeType;
  recordedByName: string;
}

// ยอดในธนาคาร (actualBalance) and ยอดยกมา (openingBalance) are both
// manually entered/kept in sync by staff — no live bank API. systemBalance
// is computed on read from openingBalance plus recorded โอนเงิน
// transactions on receipts/payment vouchers matched to this account by
// bank name — see getBankAccounts.
export interface BankAccount {
  id: string;
  bankName: string;
  accountNo: string;
  accountType: string;
  accountName: string;
  openingBalance: number;
  actualBalance: number;
  actualBalanceUpdatedAt: string | null;
  systemBalance: number;
  active: boolean;
  createdAt: string;
}

// Just the printable identity of a bank account — used on ใบแจ้งหนี้/ใบวางบิล
// so the customer knows where to pay, without pulling in BankAccount's
// balance-tracking fields (irrelevant there).
export interface PrimaryBankAccount {
  bankName: string;
  accountNo: string;
  accountName: string;
}

// One matched money-in/money-out line feeding a BankAccount's systemBalance
// — the same underlying rows getVoucherOutflowByBankName/
// getReceiptInflowByBankName in src/lib/data/bank-accounts.ts sum into a
// total, just kept itemized here for the transaction list.
export interface BankTransaction {
  id: string;
  bankName: string;
  type: "in" | "out";
  date: string;
  docNo: string;
  description: string;
  amount: number;
}

export type PettyCashTransactionType = "topup" | "expense";

// One JOB's share of a petty cash expense (see petty_cash_job_allocations).
export interface PettyCashJobAllocation {
  jobNo: string;
  amount: number;
}

export interface PettyCashTransaction {
  id: string;
  docNo: string;
  transactionDate: string;
  transactionType: PettyCashTransactionType;
  amount: number;
  description: string;
  balanceAfter: number;
  recordedById: string | null;
  recordedByName: string;
  createdAt: string;
  category: string | null;
  billerName: string | null;
  // The first / primary JOB. Every JOB the cost is split across is in jobAllocations.
  jobNo: string | null;
  jobAllocations: PettyCashJobAllocation[];
  // Which Project Sales cost column this expense counts toward (when tied to
  // a JOB); null = sort by the free-text category (rows saved before this).
  costBucket: CostBucket | null;
  // ยกเลิก: kept on the ledger but no longer counted anywhere (balance, job
  // cost, WHT certificates, printed report). See cancelPettyCashTransaction.
  isCancelled: boolean;
  vatAmount: number;
  whtAmount: number;
  // Base VAT/WHT were computed on. null on rows saved before this existed —
  // those fall back to amount - vatAmount (amount was always the gross then).
  preVatAmount: number | null;
  // Mirrors PaymentVoucher's own WHT certificate fields — billerName
  // doubles as the certificate's ผู้ถูกหักภาษี name (petty cash has no
  // separate payee field of its own).
  whtCertNo: string | null;
  whtRate: number | null;
  whtFormType: WhtFormType | null;
  payeeTaxId: string | null;
  payeeAddress: string | null;
  incomeType: WhtIncomeType;
}

export interface Employee {
  id: string;
  employeeCode: string;
  fullName: string;
  position: string | null;
  idCardNo: string | null;
  startDate: string | null;
  // Standing monthly salary — pre-fills the payroll entry form's เงินเดือน box.
  baseSalary: number;
  active: boolean;
  createdAt: string;
}

export interface PayrollEntry {
  id: string;
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  employeePosition: string | null;
  employeeIdCardNo: string | null;
  employeeStartDate: string | null;
  payPeriod: string;
  payDate: string | null;
  baseSalary: number;
  fuelAllowance: number;
  commission: number;
  incentive: number;
  otPay: number;
  diligenceAllowance: number;
  socialSecurity: number;
  withholdingTax: number;
  otherDeductions: number;
  totalIncome: number;
  totalDeductions: number;
  netSalary: number;
  note: string | null;
  preparedByName: string | null;
  createdAt: string;
}

export interface PayrollYtdSummary {
  cumulativeIncome: number;
  cumulativeTax: number;
  cumulativeSocialSecurity: number;
  cumulativeOtherDeductions: number;
}

export interface CommissionRateTier {
  id: string;
  discountPercent: number;
  commissionRatePercent: number;
}

// One fully-collected WALLPOD Project Sales job, auto-pulled (job_no,
// customer, sales rep, amount, invoice/receipt no, received date all read
// live from projects/payments) with commission fields either from an
// existing commission_entries row or defaulted to 0/unsaved.
export interface CommissionableProject {
  projectId: string;
  jobNo: string | null;
  projectName: string;
  customerName: string;
  salesRepName: string;
  projectDate: string;
  preVat: number;
  total: number;
  invoiceNo: string | null;
  receiptNo: string | null;
  receivedDate: string;
  // Every payment installment this job was actually billed/received in —
  // the printed report shows each one on its own line (invoice/receipt no.
  // and amount paid can differ per installment), not just the single
  // invoiceNo/receiptNo above (which only ever reflects one slot, for the
  // on-screen list's quick-glance column).
  installments: IncentiveInstallment[];
  discountPercent: number;
  commissionRatePercent: number;
  commissionAmount: number;
  hasCommissionEntry: boolean;
  // Whether this job's commission has been paid out, and the date it was marked paid.
  paid: boolean;
  paidDate: string | null;
}

// One payment installment printed under its job's row on the Incentive
// report — "+VAT" is that installment's own billed amount (already
// VAT-inclusive, matching payments.amount everywhere else in this app),
// percentOfTotal is how much of the job's total this slice represents
// (purely a display figure, computed from the installment amounts
// themselves — nothing stores a percent directly).
export interface IncentiveInstallment {
  label: string; // "งวดที่ 1", "งวดที่ 2", ...
  percentOfTotal: number;
  amountWithVat: number;
  invoiceNo: string | null;
  receivedDate: string | null;
  receiptNo: string | null;
}

// One job on the Incentive report for a given month — profit/cost mirror
// getFullProjectReport() exactly; costs being null (no cost data entered
// yet) means profit and the three percentage splits can't be computed,
// shown as an honest gap rather than assuming a zero cost.
export interface IncentiveReportRow {
  projectId: string;
  jobNo: string | null;
  projectDate: string;
  customerName: string;
  projectName: string;
  salesRepName: string;
  preVat: number;
  totalCost: number | null;
  profit: number | null;
  profitPercent: number | null;
  installments: IncentiveInstallment[];
  koonwayShare: number | null; // profit * 70%
  companyCommission: number | null; // profit * 15%
  incentiveAmount: number | null; // profit * 5%
  // The job's payment status (เก็บเงินเรียบร้อย / ชำระมาแล้ว 50% / รอชำระเงิน) —
  // every job in the month must be เก็บเงินเรียบร้อย for the Incentive pool
  // to actually be payable that month (see IncentiveReport.allCollected).
  status: string | null;
}

export interface IncentiveReportTotals {
  preVat: number;
  totalCost: number;
  profit: number;
  profitPercent: number;
  amountWithVat: number;
  koonwayShare: number;
  companyCommission: number;
  incentiveAmount: number;
}

// Payable only when BOTH hold for the month: total sales (preVat) reach the
// ฿800,000 threshold, and every job that month has been fully collected —
// per the user's explicit rule. Who the pool is split among isn't tied to
// any role in this app ("ทีม Support" here is a freely-named list of
// beneficiaries entered per report, not profiles.role = "support_sale") —
// staff type in however many names the report should split across.
export interface IncentiveReport {
  month: number; // 1-12
  year: number; // Gregorian
  rows: IncentiveReportRow[];
  totals: IncentiveReportTotals;
  totalSales: number; // == totals.preVat, named for clarity at the eligibility check
  allCollected: boolean;
  eligible: boolean; // totalSales >= 800,000 && allCollected
}

export type QuotationStatus = "รอตอบรับ" | "ลูกค้าตอบตกลง" | "ปฏิเสธ";

export type QuotationType = "ค่าของ" | "ค่าติดตั้ง";

// Editable boilerplate for the quotation print view (see
// quotation_print_templates) — one of these per QuotationType, letting
// staff edit the standard remark notes and installation prep-conditions
// checklist without a code change.
export type QuotationNoteTone = "normal" | "red" | "amber";

export interface QuotationPrintNote {
  text: string;
  tone: QuotationNoteTone;
}

export type QuotationConditionIcon = "check" | "person";

export interface QuotationConditionItem {
  icon: QuotationConditionIcon;
  text: string;
}

export interface QuotationConditionSection {
  heading: string;
  underline: boolean;
  items: QuotationConditionItem[];
}

export interface QuotationPrintTemplate {
  quotationType: QuotationType;
  notes: QuotationPrintNote[];
  showWhtNote: boolean;
  conditions: QuotationConditionSection[];
}

export interface QuotationPaymentTerm {
  label: string;
  percent: number;
  amount: number;
  // The amount was keyed in by hand, so it is kept as typed (percent is then
  // just amount / total, for display) instead of being worked out from percent.
  manual?: boolean;
}

export interface QuotationItem {
  id: string;
  sortOrder: number;
  productCode: string | null;
  productName: string;
  thickness: string | null;
  size: string | null;
  color: string | null;
  cuttingPattern: string | null;
  note: string | null;
  imagePath: string | null;
  unitPrice: number;
  discountPercent: number;
  netPrice: number;
  qty: number;
  unit: string;
  totalPrice: number;
}

export interface Quotation {
  id: string;
  docNo: string;
  quoteDate: string;
  projectName: string;
  attn: string | null;
  customerName: string;
  customerAddress: string | null;
  customerTel: string | null;
  customerTaxId: string | null;
  jobNumber: string | null;
  poNumber: string | null;
  deliveryDate: string | null;
  priceValidity: string | null;
  remark: string | null;
  // This quotation's own copy of the standard Remark lines. null = print the
  // per-type template's lines as they are now.
  printNotes: QuotationPrintNote[] | null;
  paymentTerms: QuotationPaymentTerm[];
  preVat: number;
  // Document-level discount applied before VAT (on top of each item's own
  // ส่วนลด %) — preVat above is already net of this; the raw pre-discount
  // subtotal is preVat + extraDiscountAmount.
  extraDiscountAmount: number;
  vat: number;
  total: number;
  salesRepId: string | null;
  salesRepName: string | null;
  status: QuotationStatus;
  quotationType: QuotationType;
  convertedProjectId: string | null;
  // Cancelled (ยกเลิก): kept on the list but no longer counted anywhere.
  isCancelled: boolean;
  // The ใบลงผลิต made from this quotation has been cancelled (see production_cancelled).
  productionCancelled: boolean;
  createdAt: string;
}

export interface QuotationDetail extends Quotation {
  items: QuotationItem[];
}

// ใบลงผลิต — accepted quotations, shown so production staff can fill in
// the JOB number and each item's product code once the job is actually
// scheduled for production. Writes go straight onto the same
// quotations.job_number / quotation_items.product_code columns the
// original quotation form already has — this is a second, focused entry
// point onto that data, not a separate copy of it.
export interface ProductionOrderItem {
  id: string;
  productName: string;
  thickness: string | null;
  size: string | null;
  color: string | null;
  cuttingPattern: string | null;
  qty: number;
  unit: string;
  productCode: string | null;
}

export interface ProductionOrder {
  id: string;
  docNo: string;
  quoteDate: string;
  projectName: string;
  customerName: string;
  salesRepName: string | null;
  jobNumber: string | null;
  preVat: number;
  total: number;
  items: ProductionOrderItem[];
  isCancelled: boolean;
}

export type BillingDocumentType = "invoice" | "billing_note" | "tax_invoice" | "receipt";

export const BILLING_DOCUMENT_LABELS: Record<BillingDocumentType, string> = {
  invoice: "ใบแจ้งหนี้",
  billing_note: "ใบวางบิล",
  tax_invoice: "ใบกำกับภาษี",
  receipt: "ใบเสร็จรับเงิน",
};

export const BILLING_DOCUMENT_LIST_PATH: Record<BillingDocumentType, string> = {
  invoice: "/dashboard/billing-documents/invoice",
  billing_note: "/dashboard/billing-documents/billing-note",
  tax_invoice: "/dashboard/billing-documents/tax-invoice",
  receipt: "/dashboard/billing-documents/receipt",
};

// A payment installment eligible to be bundled into a billing document —
// already invoiced (invoice_no set) and not yet fully received.
export interface UnbilledInvoice {
  paymentId: string;
  jobNo: string | null;
  projectName: string;
  invoiceNo: string;
  invoiceDate: string | null;
  amount: number;
  // Only populated by getReceivedInvoicesForCustomer's deposit-invoice
  // picker — how much WHT that source document itself already withheld,
  // so ticking it can credit that WHT against the current document's own.
  whtAmount?: number;
}

// An accepted quotation not yet recorded as a WALLPOD Project Sales job
// (converted_project_id is null) — eligible to be billed directly, ahead
// of the formal invoice, when a customer has no open invoice on file yet.
export interface BillableQuotation {
  id: string;
  docNo: string;
  quoteDate: string;
  projectName: string;
  total: number;
  jobNumber: string | null;
  // True when this quotation belongs to the JOB picked on the form (by its own
  // job number, or via the project recorded for that JOB).
  forJob: boolean;
  // รอตอบรับ or ลูกค้าตอบตกลง — a deposit invoice is often issued while the
  // quotation is still waiting for the customer's answer, before production.
  status: QuotationStatus;
  // The quotation's own เงื่อนไขการชำระเงิน — each term's amount is the figure
  // already quoted to the customer, so a deposit invoice can reuse it as-is.
  paymentTerms: QuotationPaymentTerm[];
}

// A Project Sales job's quotation as it stands now (found by JOB NO.), offered
// on the job's edit form so the sale amount and installments can be brought in
// line after the quotation was edited.
export interface QuotationForJob {
  docNo: string;
  status: QuotationStatus;
  preVat: number;
  total: number;
  paymentTerms: QuotationPaymentTerm[];
}

// A ใบกำกับภาษี, quotation-sourced, not yet referenced by any ใบวางบิล —
// eligible to be billed directly. ใบวางบิล is created from this instead of
// from the quotation itself once a tax invoice exists for it (see
// getBillableTaxInvoicesForCustomer) — the item still records
// `quotationId` under the hood (same insert path as billing straight from
// a quotation), which is what lets the print view's existing
// tax-invoice-reference lookup resolve it correctly.
export interface BillableTaxInvoice {
  // One row per still-unclaimed quotation on the source document, not one
  // row per document — a source document can bundle several quotations
  // (see getBillableTaxInvoicesForCustomer), and each is its own separately
  // billable/claimable unit. Unique per (sourceDocId, quotationId); safe to
  // use as a picker/selection key but NOT a real billing_notes.id — use
  // sourceDocId for that.
  id: string;
  // The real billing_notes.id of the source document — this is what must be
  // written to payments.source_tax_invoice_id (a real FK), never `id` above.
  sourceDocId: string;
  docNo: string;
  docDate: string;
  quotationId: string;
  jobNo: string | null;
  // This row's own prorated share of the source document's net payable —
  // see allocateBillingDocumentSummaryByLine — not the whole document's
  // combined total, so bundling just this quotation onto a new document
  // bills exactly its own fair share.
  netPayable: number;
  // The same share before its WHT/retention (VAT-inclusive, after discount) —
  // what a ใบเสร็จรับเงิน that withholds tax itself carries on the line.
  grossAmount: number;
  // The quotation's own live total (VAT-inclusive). A ใบกำกับภาษี/ใบแจ้งหนี้ made
  // from this row is saved at this figure, not at the source document's
  // net-of-WHT amount above, so its live preview must use it too.
  quotationTotal: number | null;
  // The tax invoice's own WHT rate — used to auto-suggest the bundling
  // document's wht_percent when this invoice is picked, so staff don't have
  // to remember and re-type a rate that's already on file.
  whtPercent: number;
  // This picker's source can be either ใบกำกับภาษี or ใบแจ้งหนี้ (see
  // getBillableTaxInvoicesForCustomer's sourceDocTypes) — shown per row so
  // the generic "ใบกำกับภาษี..." section label doesn't misdescribe a row
  // that's actually an ใบแจ้งหนี้.
  docType: "tax_invoice" | "invoice";
}

// A single manually-typed line item on an issued ใบวางบิล, offered as a
// source for ใบเสร็จรับเงิน — the one case BillableTaxInvoice above can't
// reach, since a manual line has no quotation_id/payment_id to browse by.
// Copied onto the new receipt as its own manual item (see billing_note_items
// .source_item_id), not a live reference — editable/removable like any
// other manual row once added.
export interface BillableBillingNoteItem {
  id: string;
  billingNoteDocNo: string;
  billingNoteDate: string;
  description: string;
  qty: number;
  unit: string;
  unitPrice: number;
  amount: number;
  applyWht: boolean;
  // The parent document's own job_no (set once, at that document's own
  // creation, from its JobNoSelect) — a manual line has no quotation to
  // derive a job from otherwise, so this is the only signal available for
  // narrowing the picker down to one JOB.
  jobNo: string | null;
}

// Descriptive product/service detail pulled from the quotation behind an
// invoice — used only to itemize a ใบกำกับภาษี (tax invoice), not to
// recompute any amount: the invoice's own `amount` above stays the figure
// VAT/summary math is based on, since it may not equal the full quotation
// total (e.g. a deposit installment).
export interface QuotationItemDetail {
  productCode: string | null;
  // Kept as separate fields (not a pre-joined description string) so the
  // itemized print table can give each one its own column.
  productName: string;
  thickness: string | null;
  size: string | null;
  color: string | null;
  qty: number;
  unit: string;
  unitPrice: number;
  // Per-line discount off unitPrice (%), as set on the quotation — totalPrice
  // is already qty × unitPrice after this discount, so the printed table
  // shows it explicitly instead of leaving unit price × qty ≠ line total.
  discountPercent: number;
  totalPrice: number;
}

export interface BillingDocumentItem {
  id: string;
  paymentId: string | null;
  invoiceNo: string;
  invoiceDate: string | null;
  // This line's own JOB NO. — resolved via its payment's project for
  // payment-sourced lines, or via its quotation for quotation-sourced
  // lines. A receipt commonly bundles several different JOBs for one
  // customer, so this is per-line, not just the document-level jobNo.
  jobNo: string | null;
  amount: number;
  // The document's real face value before its own WHT/retention deduction
  // (amount is already net-payable for a quotation-sourced line once a tax
  // invoice exists — see getNetPayableForQuotationIds). Equal to amount for
  // payment-sourced/manual lines, which were never netted this way.
  grossAmount: number;
  // Set instead of paymentId when this line was billed directly from an
  // accepted-but-not-yet-converted quotation (see BillableQuotation) rather
  // than an existing invoiced payment.
  quotationId?: string | null;
  // Populated only for doc_type "tax_invoice" — either the quotation this
  // line was billed from directly (quotationId set), or one found by
  // matching the invoice's project JOB NO. against a quotation's own
  // job_number. null = no matching quotation found; undefined = not
  // attempted (other doc types).
  quotationDocNo?: string | null;
  quotationItems?: QuotationItemDetail[] | null;
  // The source quotation's own document-level Extra Discount/ส่วนลดพิเศษ —
  // quotationItems above only carries raw (pre-discount) item totals, so
  // this is needed to keep the itemized summary in sync with what the
  // quotation itself actually charges after that discount.
  quotationExtraDiscountAmount?: number | null;
  // A third source, alongside paymentId/quotationId: typed directly into
  // the document with no underlying invoice or quotation (e.g. a one-off
  // charge). Set together — all four or none.
  manualDescription?: string | null;
  manualQty?: number | null;
  manualUnit?: string | null;
  manualUnitPrice?: number | null;
  // ใบวางบิล only: when this line was billed from a quotation and a
  // ใบกำกับภาษี has since been issued for that same quotation, its doc
  // no./date — printed instead of the quotation's own, since the tax
  // invoice is the document actually being collected on.
  taxInvoiceDocNo?: string | null;
  taxInvoiceDocDate?: string | null;
  // Whether this line counts toward the document's หัก ณ ที่จ่าย (WHT)
  // deduction — see billing_note_items.apply_wht.
  applyWht: boolean;
}

export interface BillingDocument {
  id: string;
  docNo: string;
  docType: BillingDocumentType;
  customerId: string;
  customerName: string;
  customerAddress: string | null;
  customerTaxId: string | null;
  customerPhone: string | null;
  docDate: string;
  creditDays: number;
  dueDate: string;
  salesRepId: string | null;
  salesRepName: string | null;
  discountAmount: number;
  whtPercent: number;
  retentionPercent: number;
  // A prior installment/deposit already received, deducted after WHT/
  // retention on the printed summary — see billing-document-summary.ts.
  depositDeductionAmount: number;
  // Free-text invoice number the deposit above was received against —
  // printed alongside the deduction line, not looked up automatically.
  depositDeductionInvoiceNo: string | null;
  // WHT already withheld on the deposit(s) above — see
  // computeBillingDocumentSummary for why this is subtracted from this
  // document's own WHT instead of withholding the full job's WHT again.
  depositWhtAmount: number;
  // Satang rounding folded into the net total (see withSatangRounding) —
  // stored per document, 0 for anything issued before it existed.
  roundingAmount: number;
  note: string | null;
  // Which JOB this document was created for — set from the JobNoSelect
  // picker at creation time, printed as "เลขที่ Job". Null for documents
  // created before this field existed, or created via a plain customer
  // search rather than the JOB picker.
  jobNo: string | null;
  // Every DISTINCT job this document covers — a ใบวางบิล/ใบเสร็จรับเงิน can
  // legitimately bundle several JOBs' invoices into one document, in which
  // case jobNo alone can't represent it; list views show this instead.
  // Always [] on BillingDocumentDetail (the view page shows each item's own
  // job directly, so computing a document-wide set serves no purpose there).
  jobNos: string[];
  // The project name of each of those jobs (same order, jobs with no name on
  // record left out), for the list's ชื่อโครงการ column. List views only.
  projectNames?: string[];
  // The document's own net payable total (after discount/VAT/WHT/
  // retention/deposit deduction — see computeBillingDocumentSummary),
  // computed server-side from its items so list views can show an amount
  // column without each one re-fetching/re-computing it themselves.
  amount: number;
  // The document's own total before VAT (after discount; for a later
  // installment, just that installment) — what the list's month total adds up.
  preVat?: number;
  createdById: string | null;
  createdByName: string | null;
  createdAt: string;
  // ใบเสร็จรับเงิน-only — null on every other doc type.
  paymentMethod: PaymentMethod | null;
  bankName: string | null;
  paymentReferenceNo: string | null;
  paymentDate: string | null;
}

export type PaymentMethod = "เงินสด" | "เช็ค" | "โอนเงิน" | "บัตรเครดิต";

export interface BillingDocumentDetail extends BillingDocument {
  items: BillingDocumentItem[];
  // Quotation doc no(s) this document traces back to (via a line's own
  // quotation link or its JOB) — printed as the "เลขที่อ้างอิง" on a
  // ใบแจ้งหนี้/ใบกำกับภาษี even for typed lines that carry no document no.
  quotationRefNos?: string[];
}

export interface ReceiptVoucherItem {
  description: string;
  amount: number;
}

// ใบสำคัญรับเงิน — the company's record of money received, issued from a
// ใบเสร็จรับเงิน. Everything is copied onto the voucher itself so later edits to
// the receipt never change an issued voucher.
export interface ReceiptVoucherLedgerLine {
  accountCode: string | null;
  description: string | null;
  debit: number;
  credit: number;
}

export interface ReceiptVoucher {
  id: string;
  docNo: string;
  docDate: string;
  // "อ้างอิง/Reference" — the receipt this was issued from.
  receiptId: string | null;
  receiptNo: string | null;
  // "ผู้ติดต่อ/Contact" — the customer who paid.
  contactName: string;
  contactTaxId: string | null;
  contactAddress: string | null;
  note: string | null;
  // Where the money came in — printed in the bank row of the voucher.
  bankName: string | null;
  bankAccountNo: string | null;
  payDate: string | null;
  recordedById: string | null;
  recordedByName: string;
  createdAt: string;
  items: ReceiptVoucherItem[];
  ledgerLines: ReceiptVoucherLedgerLine[];
  // Total of the items (รวมเป็นเงิน).
  amount: number;
}
