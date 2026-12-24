import { getWorkYear, inYear } from "@/lib/work-year";
import { redirect } from "next/navigation";
import { getPaymentVouchers } from "@/lib/data/payment-vouchers";
import { getPettyCashTransactions } from "@/lib/data/petty-cash";
import { getCurrentProfile } from "@/lib/data/profile";
import { canAccessPage } from "@/lib/permissions";
import { ExpensesDashboardView } from "./expenses-dashboard-view";

export default async function ExpensesDashboardPage() {
  const profile = await getCurrentProfile();
  if (!profile) redirect("/login");
  if (!canAccessPage(profile.role, "/dashboard/expenses")) redirect("/dashboard/sales");

  const workYear = await getWorkYear();
  const [allVouchers, allPettyCash] = await Promise.all([getPaymentVouchers(), getPettyCashTransactions()]);
  const vouchers = allVouchers.filter((v) => inYear(v.voucherDate, workYear));
  const pettyCashTransactions = allPettyCash.filter((t) => inYear(t.transactionDate, workYear));

  return <ExpensesDashboardView vouchers={vouchers} pettyCashTransactions={pettyCashTransactions} />;
}
