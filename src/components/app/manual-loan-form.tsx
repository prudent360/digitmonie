"use client";

import { useActionState, useMemo, useState } from "react";
import type { FormState } from "@/app/actions/auth";
import { FormAlert, SubmitButton } from "@/components/auth/form-bits";
import { Field, inputClass } from "@/components/form";
import { formatDate } from "@/lib/format";
import { bpsToPercent, quoteLoan, todayIso, toKobo, toNaira, type InterestMethod } from "@/lib/loans/math";

export type ManualProduct = { id: number; name: string; tenors: number[]; monthlyRateBps: number; interestMethod: InterestMethod; processingFeeBps: number; lateFeeBps: number };
type Channel = { value: string; label: string };

const ngn = (kobo: number) => `₦${toNaira(kobo).toLocaleString("en-NG", { minimumFractionDigits: kobo % 100 ? 2 : 0, maximumFractionDigits: 2 })}`;
const num = (v: string) => Number(v.replace(/[₦,\s]/g, ""));
const pctStr = (bps: number) => String(bps / 100);

/** Staff book a loan that was already paid out outside DigitMonie. The plan updates as they type. */
export function ManualLoanForm({ action, products, channels, banks, customerName, limit, maxTenor }: {
  action: (s: FormState, fd: FormData) => Promise<FormState>;
  products: ManualProduct[]; channels: Channel[]; banks: string[]; customerName: string; limit: number; maxTenor: number;
}) {
  const [state, formAction] = useActionState(action, undefined);
  const f = state?.fields ?? {};
  const first = products.find((p) => p.id === Number(f.productId)) ?? products[0];
  const [productId, setProductId] = useState(first?.id ?? 0);
  const [amount, setAmount] = useState(f.amount ?? "");
  const [tenor, setTenor] = useState(f.tenor ?? String(first?.tenors[0] ?? 3));
  const [rate, setRate] = useState(f.monthlyRate ?? pctStr(first?.monthlyRateBps ?? 0));
  const [method, setMethod] = useState<InterestMethod>((f.interestMethod as InterestMethod) ?? first?.interestMethod ?? "reducing");
  const [fee, setFee] = useState(f.processingFee ?? pctStr(first?.processingFeeBps ?? 0));
  const [lateFee, setLateFee] = useState(f.lateFee ?? pctStr(first?.lateFeeBps ?? 0));
  const [disbursedOn, setDisbursedOn] = useState(f.disbursedOn ?? todayIso());
  const [channel, setChannel] = useState(f.channel ?? channels[0]?.value ?? "bank_transfer");
  const [repaid, setRepaid] = useState(f.alreadyRepaid ?? "");

  function chooseProduct(id: number) {
    const p = products.find((x) => x.id === id);
    if (!p) return;
    setProductId(p.id);
    setRate(pctStr(p.monthlyRateBps));
    setMethod(p.interestMethod);
    setFee(pctStr(p.processingFeeBps));
    setLateFee(pctStr(p.lateFeeBps));
    if (!p.tenors.includes(Number(tenor))) setTenor(String(p.tenors[0]));
  }

  const principal = toKobo(num(amount) || 0);
  const months = Math.trunc(Number(tenor));
  const rateBps = Math.round(Number(rate) * 100);
  const feeBps = Math.round(Number(fee) * 100);
  const valid = principal > 0 && months >= 1 && months <= maxTenor && rateBps >= 0 && rateBps <= 1000 && feeBps >= 0 && /^\d{4}-\d{2}-\d{2}$/.test(disbursedOn);
  const quote = useMemo(() => (valid ? quoteLoan({ principal, tenor: months, monthlyRateBps: rateBps, method, processingFeeBps: feeBps, start: disbursedOn }) : null), [valid, principal, months, rateBps, method, feeBps, disbursedOn]);

  // Show which instalments the "already repaid" amount covers (oldest first), and which would be overdue.
  const today = todayIso();
  const repaidKobo = toKobo(num(repaid) || 0);
  const rows = useMemo(() => {
    const out = [];
    let left = repaidKobo;
    for (const l of quote?.schedule ?? []) {
      const covered = Math.min(left, l.total);
      left -= covered;
      const status = covered >= l.total ? "paid" : l.dueDate < today ? "overdue" : l.dueDate === today ? "due" : covered > 0 ? "part" : "upcoming";
      out.push({ ...l, covered, status });
    }
    return out;
  }, [quote, repaidKobo, today]);
  const overdueRows = rows.filter((r) => r.status === "overdue");

  return (
    <form action={formAction} className="grid gap-6 lg:grid-cols-[1.1fr_1fr]">
      <input type="hidden" name="productId" value={productId} />
      <div className="space-y-6">
        <FormAlert state={state} />

        <section className="rounded-[7px] border border-line bg-white p-5">
          <h2 className="text-sm font-bold text-ink">1. Loan terms</h2>
          <p className="mt-1 text-xs text-muted">Picking a loan type fills in its rates. You can change any of them to match what was agreed with {customerName}.</p>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <Field label="Loan type">
                <select className={inputClass} value={productId} onChange={(e) => chooseProduct(Number(e.target.value))} required>
                  {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </Field>
            </div>
            <Field label="Amount lent (₦)" hint={<span className="text-xs font-normal text-muted">Limit {ngn(limit)}</span>}>
              <input className={inputClass} name="amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="250,000" required />
            </Field>
            <Field label="Repay over (months)">
              <input className={inputClass} name="tenor" type="number" min={1} max={maxTenor} step={1} value={tenor} onChange={(e) => setTenor(e.target.value)} required />
            </Field>
            <Field label="Interest a month (%)">
              <input className={inputClass} name="monthlyRate" type="number" min={0} max={10} step={0.01} value={rate} onChange={(e) => setRate(e.target.value)} required />
            </Field>
            <Field label="Interest method">
              <select className={inputClass} name="interestMethod" value={method} onChange={(e) => setMethod(e.target.value as InterestMethod)}>
                <option value="reducing">Reducing balance</option>
                <option value="flat">Flat</option>
              </select>
            </Field>
            <Field label="Processing fee (% of amount)">
              <input className={inputClass} name="processingFee" type="number" min={0} max={25} step={0.01} value={fee} onChange={(e) => setFee(e.target.value)} required />
            </Field>
            <Field label="Late fee (% of a late instalment)">
              <input className={inputClass} name="lateFee" type="number" min={0} max={10} step={0.01} value={lateFee} onChange={(e) => setLateFee(e.target.value)} required />
            </Field>
            <div className="sm:col-span-2">
              <Field label="What is the loan for?"><input className={inputClass} name="purpose" defaultValue={f.purpose} maxLength={200} required /></Field>
            </div>
          </div>
        </section>

        <section className="rounded-[7px] border border-line bg-white p-5">
          <h2 className="text-sm font-bold text-ink">2. How it was paid out</h2>
          <div className="mt-4 grid gap-4 sm:grid-cols-2">
            <Field label="Date the money was paid out">
              <input className={inputClass} name="disbursedOn" type="date" max={today} value={disbursedOn} onChange={(e) => setDisbursedOn(e.target.value)} required />
            </Field>
            <Field label="Paid by">
              <select className={inputClass} name="channel" value={channel} onChange={(e) => setChannel(e.target.value)}>
                {channels.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
              </select>
            </Field>
            {channel === "bank_transfer" && (
              <>
                <Field label="Customer's bank">
                  <input className={inputClass} name="bankName" list="manual-banks" defaultValue={f.bankName} required />
                  <datalist id="manual-banks">{banks.map((b) => <option key={b} value={b} />)}</datalist>
                </Field>
                <Field label="Account number">
                  <input className={`${inputClass} font-mono tracking-wider`} name="accountNumber" inputMode="numeric" maxLength={10} pattern="\d{10}" defaultValue={f.accountNumber} required />
                </Field>
              </>
            )}
            <div className="sm:col-span-2">
              <Field label={channel === "bank_transfer" ? "Bank transfer reference" : "Reference or receipt number (optional)"}>
                <input className={inputClass} name="reference" defaultValue={f.reference} required={channel === "bank_transfer"} />
              </Field>
            </div>
            <div className="sm:col-span-2">
              <Field label="Already repaid on this loan (₦, optional)">
                <input className={inputClass} name="alreadyRepaid" inputMode="decimal" value={repaid} onChange={(e) => setRepaid(e.target.value)} placeholder="0" />
              </Field>
              <p className="mt-1 text-xs text-muted">For loans moved over from older records. It&apos;s applied to the oldest instalments first, so they aren&apos;t marked overdue.</p>
            </div>
          </div>
        </section>
      </div>

      <div className="space-y-4 lg:sticky lg:top-24 lg:self-start">
        <section className="rounded-[7px] border border-line bg-white p-5">
          <h2 className="text-sm font-bold text-ink">Repayment plan</h2>
          {!quote ? (
            <p className="mt-3 text-sm text-muted">Enter the amount, months and rates to see the plan.</p>
          ) : (
            <>
              <dl className="mt-3 divide-y divide-line text-sm">
                {([
                  ["Paid to the customer", `${ngn(quote.disbursed)} (after ${ngn(quote.processingFee)} fee)`],
                  [`Interest (${bpsToPercent(rateBps, 2)} a month, ${method === "flat" ? "flat" : "reducing"})`, ngn(quote.totalInterest)],
                  ["Total to repay", ngn(quote.totalRepayable)],
                  ["Monthly instalment", `${ngn(quote.instalment)} × ${months}`],
                  ["APR", bpsToPercent(quote.aprBps)],
                ] as const).map(([k, v]) => (
                  <div key={k} className="flex justify-between gap-4 py-2"><dt className="text-muted">{k}</dt><dd className="text-right font-semibold tabular-nums text-ink">{v}</dd></div>
                ))}
              </dl>
              {principal > limit && <p className="mt-3 rounded-[7px] bg-warning-soft px-3 py-2 text-xs text-warning">This is above {customerName}&apos;s current limit of {ngn(limit)}.</p>}
              <div className="mt-4 max-h-[420px] overflow-auto">
                <table className="w-full text-sm">
                  <thead className="sticky top-0 bg-white">
                    <tr className="text-left text-xs text-muted"><th className="py-1.5 font-semibold">#</th><th className="py-1.5 font-semibold">Due</th><th className="py-1.5 text-right font-semibold">Principal</th><th className="py-1.5 text-right font-semibold">Interest</th><th className="py-1.5 text-right font-semibold">Total</th><th className="py-1.5 pl-3 font-semibold">Status</th></tr>
                  </thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.n} className={`border-t border-line ${r.status === "overdue" ? "bg-danger-soft/40" : ""}`}>
                        <td className="py-2 text-muted">{r.n}</td>
                        <td className="py-2 text-ink">{formatDate(r.dueDate)}</td>
                        <td className="py-2 text-right tabular-nums">{ngn(r.principal)}</td>
                        <td className="py-2 text-right tabular-nums">{ngn(r.interest)}</td>
                        <td className="py-2 text-right font-semibold tabular-nums text-ink">{ngn(r.total)}</td>
                        <td className={`py-2 pl-3 text-xs font-semibold ${r.status === "paid" ? "text-success" : r.status === "overdue" ? "text-danger" : "text-muted"}`}>
                          {r.status === "paid" ? "Paid" : r.status === "overdue" ? "Overdue" : r.status === "due" ? "Due today" : r.status === "part" ? `${ngn(r.covered)} paid` : "Upcoming"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {overdueRows.length > 0 && (
                <p className="mt-3 rounded-[7px] bg-danger-soft px-3 py-2 text-xs text-danger">
                  {overdueRows.length} instalment{overdueRows.length > 1 ? "s are" : " is"} already past due. {overdueRows.length > 1 ? "They" : "It"} will be marked overdue with the {lateFee || 0}% late fee, and {customerName} will be reminded. Enter what&apos;s already been repaid if that&apos;s not right.
                </p>
              )}
            </>
          )}
        </section>
        <div className="space-y-3 rounded-[7px] border border-line bg-white p-5">
          <p className="text-sm text-body">The loan starts as <b>active</b> straight away. It&apos;s recorded in the ledger as paid from the company bank account, added to the audit log and reported to the credit bureau, and {customerName} gets a message.</p>
          <SubmitButton>Book loan</SubmitButton>
        </div>
      </div>
    </form>
  );
}
