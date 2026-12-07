import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { getDb } from "@/db";
import { loanInstalments, loanProducts, loans, payouts, type Loan } from "@/db/schema";
import { logAudit } from "@/lib/audit";
import { can, fullName, type CurrentUser } from "@/lib/auth";
import { formatDate } from "@/lib/format";
import { postJournal } from "@/lib/ledger";
import { naira, newReference, notify, report } from "./common";
import { quoteLoan, todayIso, type InterestMethod } from "./math";
import { createPayment, refreshInstalments, settlePayment, type Outcome } from "./service";
import { OPEN_STATUSES } from "./status";

/** How the money reached the customer. */
export const BOOKING_CHANNELS = [
  { value: "bank_transfer", label: "Bank transfer from the company account" },
  { value: "cash", label: "Cash" },
  { value: "migrated", label: "Moved over from older records" },
] as const;
export type BookingChannel = (typeof BOOKING_CHANNELS)[number]["value"];

export const MANUAL_LIMITS = { maxTenor: 60, maxRateBps: 1000, maxLateFeeBps: 1000, maxProcessingFeeBps: 2500, earliestDate: "2015-01-01" };

export type ManualLoanInput = {
  productId: number;
  principal: number; // kobo
  tenor: number;
  monthlyRateBps: number;
  interestMethod: InterestMethod;
  processingFeeBps: number;
  lateFeeBps: number;
  /** YYYY-MM-DD: the day the money reached the customer. The schedule counts from here. */
  disbursedOn: string;
  channel: BookingChannel;
  bankName: string;
  accountNumber: string;
  reference: string;
  purpose: string;
  /** Kobo the customer has already repaid on this loan (for loans moved over from older records). */
  alreadyRepaid: number;
};

const fail = (error: string): Outcome => ({ ok: false, error });
const isIsoDate = (v: string) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);

/**
 * Staff record a loan that was already paid out outside DigitMonie. It starts as active straight away:
 * the instalments are generated from the disbursement date, a manual payout and the matching ledger
 * entry are recorded, and anything already repaid is applied before overdue checks run.
 */
export async function bookManualLoan(staff: CurrentUser, customer: CurrentUser, input: ManualLoanInput): Promise<Outcome> {
  if (!can(staff, "loans.approve")) return fail("Only staff who approve and disburse loans can book a manual loan.");
  if (customer.role.kind !== "customer") return fail("Loans can only be booked for customers.");
  if (customer.status !== "active") return fail(`${customer.firstName}'s account is ${customer.status}, so it can't take a new loan.`);
  if (customer.kycTier < 1) return fail(`Verify ${customer.firstName}'s identity first, so the loan can be reported to the credit bureau.`);

  const db = await getDb();
  const [open] = await db.select({ reference: loans.reference, status: loans.status }).from(loans)
    .where(and(eq(loans.userId, customer.id), inArray(loans.status, [...OPEN_STATUSES, "defaulted"]))).limit(1);
  if (open) return fail(`${customer.firstName} already has an open loan (${open.reference}). Close it before booking another.`);

  const [product] = await db.select().from(loanProducts).where(eq(loanProducts.id, input.productId));
  if (!product) return fail("Choose a loan type.");
  if (!Number.isFinite(input.principal) || input.principal < 100_00) return fail("Enter the loan amount (at least ₦100).");
  if (input.principal > 1_000_000_000_00) return fail("That amount is too large. Check it and try again.");
  if (!Number.isInteger(input.tenor) || input.tenor < 1 || input.tenor > MANUAL_LIMITS.maxTenor) return fail(`Repayment period must be between 1 and ${MANUAL_LIMITS.maxTenor} months.`);
  if (!(input.monthlyRateBps >= 0 && input.monthlyRateBps <= MANUAL_LIMITS.maxRateBps)) return fail("Monthly interest must be between 0% and 10%.");
  if (!(input.processingFeeBps >= 0 && input.processingFeeBps <= MANUAL_LIMITS.maxProcessingFeeBps)) return fail("Processing fee must be between 0% and 25%.");
  if (!(input.lateFeeBps >= 0 && input.lateFeeBps <= MANUAL_LIMITS.maxLateFeeBps)) return fail("Late fee must be between 0% and 10%.");
  if (input.interestMethod !== "reducing" && input.interestMethod !== "flat") return fail("Choose how interest is charged.");
  if (!isIsoDate(input.disbursedOn)) return fail("Enter the date the money was paid out.");
  if (input.disbursedOn > todayIso()) return fail("The payout date can't be in the future. Book the loan once the money has been sent.");
  if (input.disbursedOn < MANUAL_LIMITS.earliestDate) return fail("That payout date is too far in the past.");
  if (!BOOKING_CHANNELS.some((c) => c.value === input.channel)) return fail("Choose how the money was paid out.");
  if (input.purpose.trim().length < 3) return fail("Say what the loan is for.");
  const reference = input.reference.trim();
  if (input.channel === "bank_transfer") {
    if (input.bankName.trim().length < 2) return fail("Enter the customer's bank.");
    if (!/^\d{10}$/.test(input.accountNumber)) return fail("Enter the 10-digit account number the money was sent to.");
    if (reference.length < 4) return fail("Enter the bank transfer reference.");
  }
  if (reference) {
    const [taken] = await db.select({ id: payouts.id }).from(payouts).where(eq(payouts.reference, reference));
    if (taken) return fail("That reference has already been used for another payout.");
  }

  const quote = quoteLoan({ principal: input.principal, tenor: input.tenor, monthlyRateBps: input.monthlyRateBps, method: input.interestMethod, processingFeeBps: input.processingFeeBps, start: input.disbursedOn });
  if (!Number.isFinite(input.alreadyRepaid) || input.alreadyRepaid < 0) return fail("Enter how much has already been repaid, or leave it empty.");
  if (input.alreadyRepaid > quote.totalRepayable) return fail(`Already repaid can't be more than the ${naira(quote.totalRepayable)} total repayable.`);

  const channelLabel = BOOKING_CHANNELS.find((c) => c.value === input.channel)!.label;
  const payoutReference = reference || newReference("BK");
  const disbursedAt = new Date(`${input.disbursedOn}T12:00:00+01:00`);
  const bankName = input.channel === "bank_transfer" ? input.bankName.trim() : channelLabel;
  const accountNumber = input.channel === "bank_transfer" ? input.accountNumber : "";

  const loan = await db.transaction(async (tx) => {
    const [created] = await tx.insert(loans).values({
      reference: newReference("LN"), userId: customer.id, productId: product.id, status: "active",
      principal: input.principal, tenorMonths: input.tenor, monthlyRateBps: input.monthlyRateBps, interestMethod: input.interestMethod,
      processingFee: quote.processingFee, lateFeeBps: input.lateFeeBps, totalInterest: quote.totalInterest, totalRepayable: quote.totalRepayable,
      instalment: quote.instalment, aprBps: quote.aprBps, purpose: input.purpose.trim().slice(0, 200),
      payoutBank: bankName, payoutBankCode: null, payoutAccount: accountNumber, payoutName: fullName(customer),
      termsAcceptedAt: null, approvedById: staff.id, approvedAt: new Date(),
      disbursedById: staff.id, disbursedAt, disbursementReference: payoutReference, bookedManually: true,
    }).returning();
    await tx.insert(loanInstalments).values(quote.schedule.map((l) => ({ loanId: created.id, n: l.n, dueDate: l.dueDate, principal: l.principal, interest: l.interest })));
    await tx.insert(payouts).values({
      loanId: created.id, method: "manual", amount: quote.disbursed, bankName, accountNumber, accountName: fullName(customer),
      reference: payoutReference, status: "successful", initiatedById: staff.id, completedAt: disbursedAt,
    });
    await postJournal(tx, {
      reference: `payout:${payoutReference}`, description: `Loan ${created.reference} booked manually (${channelLabel.toLowerCase()}, paid out ${input.disbursedOn})`, loanId: created.id, createdById: staff.id,
      lines: [
        { account: "loansReceivable", debit: created.principal },
        { account: "bank", credit: quote.disbursed },
        { account: "feeIncome", credit: quote.processingFee },
      ],
    });
    return created;
  });

  await logAudit({
    actorId: staff.id, action: "loan.booked_manually",
    summary: `booked ${naira(loan.principal)} ${product.name} for ${fullName(customer)} (${loan.reference}) over ${loan.tenorMonths} month${loan.tenorMonths > 1 ? "s" : ""} at ${loan.monthlyRateBps / 100}% a month, paid out ${input.disbursedOn} by ${channelLabel.toLowerCase()} (ref ${payoutReference})`,
    target: { type: "loan", id: loan.id }, details: { ...input, accountNumber: accountNumber ? `••${accountNumber.slice(-4)}` : "" },
  });
  await report(loan, "disbursed");

  let current: Loan = loan;
  if (input.alreadyRepaid > 0) {
    const payment = await createPayment(loan, input.alreadyRepaid, "manual", staff.id, `Repaid before the loan was booked in DigitMonie`);
    current = (await settlePayment(payment.reference, { notifyCustomer: false })).loan ?? loan;
  }

  // Mark any past-due instalments overdue now (with their late fee), rather than waiting for the daily job.
  await refreshInstalments();
  if (current.status === "active") {
    const [next] = await db.select().from(loanInstalments).where(and(eq(loanInstalments.loanId, loan.id), inArray(loanInstalments.status, ["upcoming", "due", "overdue"]))).orderBy(loanInstalments.n).limit(1);
    const nextText = next ? ` Your next repayment of ${naira(next.principal + next.interest - next.paid)} is due on ${formatDate(next.dueDate)}.` : "";
    await notify(customer.id, `we've added your ${naira(loan.principal)} loan (${loan.reference}) to your DigitMonie account.${nextText}`, { title: "Your loan is in the app" });
  }
  return { ok: true, loanId: loan.id, message: "Loan booked. The repayment plan has started." };
}
