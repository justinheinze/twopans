import { IntentLink as Link } from "@/components/IntentLink";
import { DateTime } from "luxon";
import { notFound } from "next/navigation";
import { Search } from "lucide-react";
import { ownerMoneyLines } from "@/core/journal";
import { formatMoney } from "@/core/money";
import { listPayments } from "@/core/payments";
import { listDeposits } from "@/core/reconcile";
import { can } from "@/core/roles";
import { ledger } from "@/lib/db";
import { businessBasics, keptScreen, requireMembership } from "@/lib/session";
import { planFor, PROFILE_SOURCE_COLUMNS } from "@/lib/sources";
import { DayList, groupRows, MonthNav } from "@/components/ui";

type Show = "all" | "in" | "out" | "deposits" | "owner";
interface Entry {
  key: string; kind: "in" | "out" | "deposit" | "owner"; date: string; sort: string; href: string;
  title: string; sub: string | null; flag?: string; amount: number;
}

/**
 * Phones' second tab: one month of money in, money out and deposits in one
 * list, newest first, by day. Filters narrow it in one tap instead of
 * visiting three pages. Payments, Expenses and Deposits still open on their own.
 * Money the owner put in or took out (a bank line set aside as an owner draw
 * or contribution) is listed too, but it is neither income nor an expense, so
 * it stays out of the totals.
 */
export default async function Activity({ params, searchParams }: {
  params: Promise<{ businessId: string }>;
  searchParams: Promise<{ month?: string; show?: string }>;
}) {
  const { businessId } = await params;
  const m = await requireMembership(businessId);
  if (!can(m.role, "viewReports")) notFound();
  const q = await searchParams;
  const { currency, timeZone } = await businessBasics(m);
  const month = q.month && /^\d{4}-(0[1-9]|1[0-2])$/.test(q.month) ? q.month : DateTime.now().setZone(timeZone).toFormat("yyyy-MM");
  // Kept until something in the business is saved (keptScreen): flipping between tabs doesn't ask the database again.
  const { payments, expenses, deposits, owner } = await keptScreen(m, ["activity", month], () => ledger.tx(m.actor, async (db) => {
    const p = (await db.query(`SELECT ${PROFILE_SOURCE_COLUMNS} FROM business_profiles WHERE business_id = $1`, [businessId])).rows[0];
    const { features } = planFor(p);
    const expenses = (await db.query(
      `SELECT e.id, to_char(e.incurred_on, 'YYYY-MM-DD') AS date, e.amount_minor::bigint AS amount, e.memo, pa.display_name AS vendor,
              (SELECT c.name FROM expense_lines l JOIN categories c ON c.id = l.category_id WHERE l.expense_id = e.id AND l.voided_at IS NULL ORDER BY l.amount_minor DESC LIMIT 1) AS category,
              EXISTS (SELECT 1 FROM receipts r WHERE r.expense_id = e.id AND r.voided_at IS NULL) AS receipt, e.created_at
         FROM expenses e LEFT JOIN parties pa ON pa.id = e.vendor_party_id
        WHERE e.business_id = $1 AND e.voided_at IS NULL
          AND e.incurred_on >= ($2 || '-01')::date AND e.incurred_on < ($2 || '-01')::date + interval '1 month'
        ORDER BY e.incurred_on DESC, e.created_at DESC`,
      [businessId, month],
    )).rows;
    return {
      payments: await listPayments(db, businessId, month),
      expenses,
      deposits: features.deposits ? (await listDeposits(db, businessId)).filter((d) => d.arrivalOn.startsWith(month)) : null,
      owner: await ownerMoneyLines(db, businessId, {
        from: `${month}-01`, to: DateTime.fromFormat(month, "yyyy-MM").plus({ months: 1 }).toFormat("yyyy-MM-01"),
      }),
    };
  }));
  const money = (v: number) => formatMoney(v, currency);
  const show: Show = q.show === "in" || q.show === "out" || (q.show === "deposits" && deposits) || (q.show === "owner" && owner.length > 0) ? q.show : "all";

  const entries: Entry[] = [
    ...payments.map((p): Entry => ({
      key: `p:${p.id}`, kind: "in", date: p.date, sort: `${p.date} ${DateTime.fromFormat(p.time, "h:mm a").toFormat("HH:mm")}`,
      href: `/b/${businessId}/payments/${p.id}`, title: p.client ?? "Walk-in",
      sub: p.refundedMinor > 0 ? `${p.time}, ${money(p.refundedMinor)} refunded` : p.time, amount: p.grossMinor - p.refundedMinor,
    })),
    ...expenses.map((e): Entry => ({
      key: `e:${e.id}`, kind: "out", date: e.date, sort: `${e.date} 99:99`,
      href: `/b/${businessId}/expenses/${e.id}`, title: e.vendor ?? "No vendor",
      sub: [e.category, e.memo].filter(Boolean).join(", ") || null, flag: e.receipt ? undefined : "No receipt", amount: Number(e.amount),
    })),
    ...(deposits ?? []).map((d): Entry => {
      const off = d.linkedCount > 0 && d.linkedNetMinor !== d.netMinor;
      return {
        key: `d:${d.id}`, kind: "deposit", date: d.arrivalOn, sort: `${d.arrivalOn} 99:98`,
        href: `/b/${businessId}/deposits/${d.id}`, title: "Deposit",
        sub: d.bankTransactionId ? "At the bank" : null,
        flag: off ? `Off by ${money(Math.abs(d.linkedNetMinor - d.netMinor))}` : !d.bankTransactionId ? "Not at the bank yet" : undefined,
        amount: d.netMinor,
      };
    }),
    ...owner.map((o): Entry => ({
      key: `o:${o.id}`, kind: "owner", date: o.date, sort: `${o.date} 99:97`,
      href: `/b/${businessId}/reports/journal?month=${month}`, title: o.amountMinor > 0 ? "You put money in" : "You took money out",
      sub: `${o.account}, ${o.description}`, amount: o.amountMinor,
    })),
  ]
    // Deposits move money already counted as payments, so they have their own filter rather than sitting in All.
    .filter((e) => (show === "all" && e.kind !== "deposit") || (show === e.kind) || (show === "deposits" && e.kind === "deposit"))
    .sort((a, b) => (a.sort < b.sort ? 1 : a.sort > b.sort ? -1 : 0));

  // A day's line: what came in less what went out. Deposits move money already
  // counted, and the owner's own money is neither income nor an expense, so both are left out.
  const net = (rows: Entry[]) => rows.reduce((t, e) => t + (e.kind === "in" ? e.amount : e.kind === "out" ? -e.amount : 0), 0);
  const today = DateTime.now().toISODate();
  const signed = (e: Entry) =>
    e.kind === "in" || (e.kind === "owner" && e.amount > 0) ? `+${money(Math.abs(e.amount))}`
      : e.kind === "out" || e.kind === "owner" ? `−${money(Math.abs(e.amount))}` : money(e.amount);
  const groups = groupRows(entries, (e) => e.date).map((g) => {
    const n = net(g.rows);
    const summary = show === "deposits" ? money(g.rows.reduce((t, e) => t + e.amount, 0)) : show === "owner" ? undefined : n === 0 ? undefined : n > 0 ? `+${money(n)}` : `−${money(-n)}`;
    return {
      key: g.key,
      label: g.key === today ? "Today" : DateTime.fromISO(g.key).toFormat("cccc, LLL d"),
      summary,
      rows: g.rows.map((e) => ({
        key: e.key, href: e.href, title: e.title, sub: e.sub, flag: e.flag,
        right: <span className={`money num ${e.kind}`}>{signed(e)}</span>,
      })),
    };
  });

  const d = DateTime.fromFormat(month, "yyyy-MM");
  const keep = show === "all" ? "" : `&show=${show}`;
  const filters: { show: Show; label: string }[] = [
    { show: "all", label: "All" }, { show: "in", label: "Money in" }, { show: "out", label: "Money out" },
    ...(deposits ? [{ show: "deposits" as const, label: "Deposits" }] : []),
    ...(owner.length > 0 ? [{ show: "owner" as const, label: "Your money" }] : []),
  ];
  const totalIn = payments.reduce((t, p) => t + p.grossMinor - p.refundedMinor, 0);
  const totalOut = expenses.reduce((t, e) => t + Number(e.amount), 0);
  return (
    <div className="activity">
      <div className="screen-head">
        <h1>Activity</h1>
        <button type="button" className="screen-find" data-open-find aria-label="Find a name or amount"><Search size={22} aria-hidden /></button>
      </div>
      <nav className="seg" aria-label="Show">
        {filters.map((f) => (
          <Link key={f.show} href={`?month=${month}${f.show === "all" ? "" : `&show=${f.show}`}`} aria-current={f.show === show ? "true" : undefined} replace scroll={false}>{f.label}</Link>
        ))}
      </nav>
      <MonthNav
        prevHref={`?month=${d.minus({ months: 1 }).toFormat("yyyy-MM")}${keep}`} prevLabel={d.minus({ months: 1 }).toFormat("LLLL")}
        current={d.toFormat("LLLL yyyy")}
        nextHref={`?month=${d.plus({ months: 1 }).toFormat("yyyy-MM")}${keep}`} nextLabel={d.plus({ months: 1 }).toFormat("LLLL")}
      />
      <p className="activity-sum">
        <span>In <strong className="num">{money(totalIn)}</strong></span>
        <span>Out <strong className="num">{money(totalOut)}</strong></span>
      </p>
      <DayList groups={groups} empty={show === "all" ? "Nothing this month." : "Nothing like that this month."} />
    </div>
  );
}
