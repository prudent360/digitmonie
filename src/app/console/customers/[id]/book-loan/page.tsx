import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { and, asc, eq, inArray } from "drizzle-orm";
import { bookManualLoanAction } from "@/app/actions/loans";
import { ManualLoanForm } from "@/components/app/manual-loan-form";
import { PageHeader } from "@/components/ui";
import { getDb } from "@/db";
import { loanProducts, loans } from "@/db/schema";
import { fullName, loadUser, requirePermission } from "@/lib/auth";
import { creditLimit } from "@/lib/credit/limits";
import { BOOKING_CHANNELS, MANUAL_LIMITS } from "@/lib/loans/manual";
import { OPEN_STATUSES } from "@/lib/loans/status";
import { listBanks } from "@/lib/payments/banks";

export const metadata: Metadata = { title: "Book a manual loan" };

export default async function BookManualLoanPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePermission("loans.approve");
  const customer = await loadUser(Number((await params).id) || 0);
  if (!customer || customer.role.kind !== "customer") notFound();
  const back = `/console/customers/${customer.id}`;
  const db = await getDb();
  // Inactive products are allowed: older loans may have been on a product that's no longer offered.
  const products = await db.select().from(loanProducts).orderBy(asc(loanProducts.minAmount));
  const [open] = await db.select({ id: loans.id, reference: loans.reference }).from(loans)
    .where(and(eq(loans.userId, customer.id), inArray(loans.status, [...OPEN_STATUSES, "defaulted"]))).limit(1);
  const blocked = open ? <>{customer.firstName} already has an open loan (<Link href={`/console/loans/${open.id}`} className="font-mono font-semibold text-brand">{open.reference}</Link>). It must be closed before you book another.</>
    : customer.status !== "active" ? `${customer.firstName}'s account is ${customer.status}, so it can't take a new loan.`
    : customer.kycTier < 1 ? `Verify ${customer.firstName}'s identity first, so the loan can be reported to the credit bureau.`
    : !products.length ? "Create a loan product first (Console → Products)."
    : null;
  const { limit } = await creditLimit(customer.id, customer.kycTier);

  return (
    <div className="space-y-6">
      <Link href={back} className="text-sm font-semibold text-brand">← {fullName(customer)}</Link>
      <PageHeader title={`Book a manual loan for ${customer.firstName}`} subtitle="For a loan already paid out outside DigitMonie: cash, your own bank transfer, or older records. The repayment plan starts from the payout date." />
      {blocked ? (
        <p className="rounded-[7px] border border-warning/30 bg-warning-soft px-4 py-3 text-sm text-warning">{blocked}</p>
      ) : (
        <ManualLoanForm
          action={bookManualLoanAction.bind(null, customer.id)}
          products={products.map(({ id, name, tenors, monthlyRateBps, interestMethod, processingFeeBps, lateFeeBps, active }) => ({ id, name: active ? name : `${name} (no longer offered)`, tenors, monthlyRateBps, interestMethod, processingFeeBps, lateFeeBps }))}
          channels={BOOKING_CHANNELS.map((c) => ({ value: c.value, label: c.label }))}
          banks={(await listBanks()).map((b) => b.name)}
          customerName={customer.firstName}
          limit={limit}
          maxTenor={MANUAL_LIMITS.maxTenor}
        />
      )}
    </div>
  );
}
