/**
 * Payroll rules (29 Dec 2026) — pure sums, no database.
 *
 * Late circles, as on the company's Circle Report sheet:
 *   total = this month + brought forward − removed for coming early
 *   1 circle is waived, then every 5 small / 3 big = 1 day's salary,
 *   and what is left over is carried to the next month.
 *   5 small → 1 waived, 4 carried. 6 small → 1 waived, 1 day cut, 0 carried.
 *   3 big   → 1 waived, 2 carried. 4 big   → 1 waived, 1 day cut, 0 carried.
 */
export const SMALL_PER_DAY = 5;
export const BIG_PER_DAY = 3;
export const WAIVED_CIRCLES = 1;
/** Leave the company gives each month, for approved leave only. */
export const FREE_LEAVE = 1;
/**
 * The payroll's first month here. Opening figures (leave balance, circles
 * brought forward) are typed in this month only; after it every opening is the
 * month before's closing, so it can't be typed wrong.
 */
export const PAYROLL_START = "2026-12";

export const r2 = (n: number) => Math.round(n * 100) / 100;

export const daysInMonth = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).getUTCDate();
export const nextMonth = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1)).toISOString().slice(0, 7);
export const previousMonth = (month: string) => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)) - 2, 1)).toISOString().slice(0, 7);

export interface CircleSum {
  /** Brought forward from last month. */
  cf: number;
  current: number;
  /** Removed for coming early (approved). */
  adjusted: number;
  waived: number;
  /** Salary days cut. */
  days: number;
  /** Carried to next month. */
  next: number;
}

export function circleSum(cf: number, current: number, adjusted: number, perDay: number): CircleSum {
  const left = Math.max(0, cf + current - adjusted);
  const waived = Math.min(WAIVED_CIRCLES, left);
  const counted = left - waived;
  return { cf, current, adjusted, waived, days: Math.floor(counted / perDay), next: counted % perDay };
}

export interface CircleEntry {
  month: string;
  smallCircles: number | null;
  bigCircles: number | null;
  cfSmall: number | null;
  cfBig: number | null;
  adjSmall: number | null;
  adjBig: number | null;
  earlyComing: number | null;
  cfEarly: number | null;
}

/** One person's circles for `month`, following the carry-forward through every month before it. */
export function circlesFor(entries: CircleEntry[], month: string) {
  const by = new Map(entries.map((e) => [e.month, e]));
  const first = entries.map((e) => e.month).filter((m) => m <= month).sort()[0] ?? month;
  let small = 0;
  let big = 0;
  let early = 0;
  for (let m = first; ; m = nextMonth(m)) {
    const e = by.get(m);
    const adjSmall = e?.adjSmall ?? 0;
    const adjBig = e?.adjBig ?? 0;
    const s = circleSum(e?.cfSmall ?? small, e?.smallCircles ?? 0, adjSmall, SMALL_PER_DAY);
    const b = circleSum(e?.cfBig ?? big, e?.bigCircles ?? 0, adjBig, BIG_PER_DAY);
    const cfEarly = e?.cfEarly ?? early;
    // One early-coming day can remove one late circle.
    early = Math.max(0, cfEarly + (e?.earlyComing ?? 0) - adjSmall - adjBig);
    if (m >= month) return { small: s, big: b, early: { cf: cfEarly, current: e?.earlyComing ?? 0, next: early } };
    small = s.next;
    big = b.next;
  }
}

/** One person's leave in a month, from attendance. */
export interface LeaveDays {
  present: number;
  /** Days covered by an advance leave application. */
  paidAuto: number;
  /** Leave without an advance application = absent. */
  unpaidLeave: number;
  absent: number;
  halfDays: number;
}

/**
 * Leave of a month (30 Dec 2026). Approved leave (a name under "Advance Leave
 * application received") is covered by the company's 1 free day. What is left of
 * it, and absent days, are taken from a leave balance above zero; the rest is cut.
 * A balance below zero (`owed` days) is cut in that same month.
 */
export function splitLeave(i: Omit<LeaveDays, "present">, openBalance: number) {
  const approved = i.paidAuto;
  const absentDays = r2(i.unpaidLeave + i.absent + i.halfDays / 2);
  const freeLeave = Math.min(approved, FREE_LEAVE);
  const fromBalance = Math.min(r2(approved - freeLeave + absentDays), Math.max(0, openBalance));
  return { approved, absentDays, freeLeave, fromBalance, owed: Math.max(0, r2(-openBalance)), attendanceDays: r2(approved - freeLeave - fromBalance + absentDays) };
}

/** First month needed to know the leave balance of `month`: where HR typed it, or the payroll's first month. */
export const leaveStart = (typed: { month: string; cfLeave: number | null }[], month: string) =>
  typed.filter((t) => t.month <= month && t.cfLeave !== null).map((t) => t.month).sort().at(-1) ?? PAYROLL_START;

/**
 * Leave balance for `month`:
 *   available = opening + 1 free day (not given to someone who was only absent)
 *   closing   = available − leave and absent days it covers, and is next month's opening.
 * So whoever comes on every working day keeps the free day. An opening below
 * zero is cut from this month's salary, so the balance starts from 0 again.
 * A closing typed by HR replaces the automatic one and carries on from there.
 * null = nothing known (no attendance and nothing typed).
 */
export function leaveBalanceFor(typed: { month: string; cfLeave: number | null; closeLeave?: number | null }[], days: (month: string) => LeaveDays | null, month: string) {
  const by = new Map(typed.map((t) => [t.month, t]));
  const start = leaveStart(typed, month);
  if (month < start || (!days(month) && !by.get(start)?.cfLeave && !typed.some((t) => t.month <= month && t.closeLeave != null))) return null;
  let open = 0;
  for (let m = start; ; m = nextMonth(m)) {
    const d = days(m);
    open = by.get(m)?.cfLeave ?? open;
    const l = splitLeave(d ?? { paidAuto: 0, unpaidLeave: 0, absent: 0, halfDays: 0 }, open);
    const free = l.approved === 0 && l.absentDays > 0 ? 0 : FREE_LEAVE;
    const earned = d && d.present > 0 && l.approved + l.absentDays === 0 ? FREE_LEAVE : 0;
    const autoClose = r2(Math.max(0, open) - l.fromBalance + earned);
    const close = by.get(m)?.closeLeave ?? autoClose;
    if (m >= month) return { open, available: r2(Math.max(0, open) + free), used: l.fromBalance, earned, close, autoClose };
    open = close;
  }
}

export interface AdvanceItem {
  amount: number;
  monthly: number;
  startMonth: string;
  /** Paid back before startMonth (e.g. before MailPilot was used). */
  recovered?: number;
}
export interface AdvanceMonth {
  month: string;
  /** Pending before this month's deduction. */
  open: number;
  deduct: number;
  left: number;
}

/**
 * Advance recovery for `month`, until nothing is left. The monthly deduction is
 * the agreed one until HR types another; a typed amount then stays for the next
 * months too. Typed 0 = no deduction in that month only.
 */
export function advanceFor(items: AdvanceItem[], typed: { month: string; advance: number | null }[], month: string) {
  const by = new Map(typed.map((t) => [t.month, t.advance]));
  const first = items.map((i) => i.startMonth).sort()[0];
  const now = by.get(month) ?? null;
  const none = { amount: 0, start: null as string | null, open: 0, planned: 0, deduct: now ?? 0, left: 0, finish: null as string | null, history: [] as AdvanceMonth[] };
  if (!first || first > month) return none;
  let left = 0;
  let amount = 0;
  let rate = 0;
  let start: string | null = null;
  let history: AdvanceMonth[] = [];
  for (let m = first; ; m = nextMonth(m)) {
    // Paid back: what comes later is a new advance.
    if (left === 0) [amount, rate, start, history] = [0, 0, null, []];
    for (const i of items) {
      if (i.startMonth !== m) continue;
      start ??= m;
      amount = r2(amount + i.amount);
      left = r2(left + Math.max(0, i.amount - (i.recovered ?? 0)));
      rate = r2(rate + i.monthly);
    }
    if (!start) {
      if (m >= month) return none;
      continue;
    }
    const open = left;
    const planned = Math.min(open, rate);
    const t = by.get(m) ?? null;
    const deduct = Math.min(open, t ?? planned);
    if (t) rate = t;
    left = Math.max(0, r2(open - deduct));
    history.push({ month: m, open, deduct, left });
    if (m >= month) {
      // The month the last rupee is paid back, at the present deduction.
      let finish: string | null = null;
      if (left > 0 && rate > 0 && left / rate <= 600) for (let n = Math.ceil(left / rate), f = m; n > 0; n--) finish = f = nextMonth(f);
      return { amount, start, open, planned, deduct, left, finish, history };
    }
  }
}

export interface SalaryInput extends Omit<LeaveDays, "present"> {
  salary: number | null;
  /** Calendar days of the month: one day's salary = salary ÷ this. */
  monthDays: number;
  /** Leave balance at the start of the month. */
  openBalance: number;
  /** Weekly offs inside continuous leave. */
  weeklyOffs: number;
  misDays: number;
  smallDays: number;
  bigDays: number;
  /** Typed by HR. */
  otherDays: number | null;
  /** Put on hold last month: cut now. */
  heldBefore: number;
  /** Put on hold this month: cut next month instead. */
  holdDays: number | null;
  /** HR's own leave deduction in days; null = automatic. */
  leaveCut: number | null;
  /** HR's own total of days; null = automatic. */
  daysCut: number | null;
  nps: number | null;
  advance: number;
}

export function computeSalary(i: SalaryInput) {
  const leave = splitLeave(i, i.openBalance);
  /** Leave deduction: leave and absent days not covered, weekly offs inside them, and a balance below zero. */
  const autoLeaveCut = r2(leave.attendanceDays + i.weeklyOffs + leave.owed);
  const leaveCut = i.leaveCut ?? autoLeaveCut;
  const allDays = r2(leaveCut + i.misDays + i.smallDays + i.bigDays + (i.otherDays ?? 0) + i.heldBefore);
  const autoDays = r2(Math.max(0, allDays - (i.holdDays ?? 0)));
  const daysCut = i.daysCut ?? autoDays;
  const cutAmount = i.salary === null ? null : Math.min(i.salary, Math.round((i.salary / i.monthDays) * daysCut));
  const net = i.salary === null || cutAmount === null ? null : Math.round(i.salary - cutAmount - (i.nps ?? 0) - i.advance);
  return { ...leave, leaveCut, autoLeaveCut, allDays, autoDays, daysCut, cutAmount, net };
}

/** What each column of the Payroll table means, in the same order — on the page and in the Excel. */
export const payrollColumns = (monthDays: number, circleMonth: string): [string, string][] => [
  ["Sl. No", "Serial number inside the company. It starts from 1 again for every company."],
  ["Advance: start of month", "What the person still owes before this month's salary. Typed once, for a new advance; after that it is last month's closing."],
  ["Advance: deducted", "Cut from this month's salary. Typed once; it repeats every month until the advance is paid back. Type 0 to skip one month."],
  ["Advance: closing", "Start of month − deducted. It becomes next month's start."],
  ["NPS", "You type it. Cut from the salary every month."],
  ["Monthly salary", "You type it. The full salary for the month, before any cut."],
  ["Total working days", "Days in the month without Sundays, 2nd Saturday and holidays."],
  ["Payable days", "Days the person was present (late, work from home and on duty count; a half day = ½)."],
  ["Unpaid leave", "Total days cut from the salary = leave deduction + MIS cut + small circle cut + big circle cut (and hold or other days, if any)."],
  ["MIS approved", "Days the MIS was filled properly."],
  ["MIS not approved (red)", "Days with a red circle: MIS not filled, or not filled properly."],
  ["MIS brought forward", "Red circles left over from last month."],
  ["MIS cut", "Brought forward + this month's red circles. Every 5 = 1 day."],
  ["MIS carry forward", "Red circles left over after the cut. They are added to next month's."],
  ["Small late circles", `Brought forward + ${circleMonth} − 1 waived. Every 5 = 1 day cut; the rest is carried forward.`],
  ["Big late circles", `Brought forward + ${circleMonth} − 1 waived. Every 3 = 1 day cut; the rest is carried forward.`],
  ["Opening balance", "Leaves pending from last month. Typed only in December 2026; after that it is last month's closing balance. Below zero = days still to be cut: they are cut this month."],
  ["Available", "Opening balance + this month's 1 free day. The free day is not given to someone who was only absent. An opening below zero counts as 0 here."],
  ["Leave availed", 'Approved leave taken: days covered by "Advance Leave application received" on an Intimation Report.'],
  ["Absent", "Days absent, or on leave without an advance application (half day = ½)."],
  ["Closing balance", "Available − leave availed − absent days, as far as the balance goes. You can type your own number. It becomes next month's opening balance and does not change this month's salary."],
  ["Deduction", "Days cut for leave: leave availed and absent days above the available balance + weekly offs in the middle of continuous leave + an opening balance below zero. You can type your own number: the unpaid leave and the salary follow."],
  ["MIS sheet", "Link to the month's MIS / circle sheet (small and big circles). A new one is attached every month."],
  ["Query form", "Link to the form for queries and corrections, e.g. leave was intimated but the person came. It stays for the next months until you change it."],
  ["One day's salary", `Monthly salary ÷ ${monthDays} (days in this month).`],
  ["Amount cut", "One day's salary × unpaid leave."],
  ["Actual salary", "Monthly salary − amount cut − NPS − advance deducted."],
];

/** The rules in words — on the Payroll page and in the Excel. */
export const PAYROLL_RULES = [
  "One day's salary = monthly salary ÷ the days in that month (31, 30 or 28/29).",
  'Approved leave = days covered by "Advance Leave application received" on any Intimation Report, also when the day\'s own report lists the person.',
  "Absent = absent, or on leave without an advance application. Half day = ½ day.",
  "1 day a month is free, only for approved leave.",
  "More approved leave, and absent days, are taken from the opening leave balance when it is above zero. What is above the balance is cut.",
  "An opening balance below zero is cut in that same month (e.g. −2 = 2 days cut), and the balance starts from 0 again.",
  "No free day for absent days: a name that is only in the Intimation part of the report, without an advance application, uses the opening balance; without a balance every day is cut.",
  "Whoever comes on every working day keeps the month's free day in the leave balance.",
  "Opening balances come from last month's closing by themselves and can't be typed after December 2026. To correct one, type the closing balance in the month before.",
  "Continuous leave over a weekly off (e.g. Saturday, Sunday, Monday): the weekly off is cut too, whether the leave is approved or not. The free day and the leave balance do not cover it.",
  "Hold: days put on hold are not cut this month. They are cut in the next month's salary, at that month's one-day rate.",
  "Small late circles: 1 waived a month, then 5 = 1 day's salary; what is left is carried to the next month (5 → 4 carried, 6 → 1 day).",
  "Big late circles: 1 waived a month, then 3 = 1 day's salary; what is left is carried to the next month (3 → 2 carried, 4 → 1 day).",
  "Coming at least 30 minutes early can remove small or big circles, once approved.",
  "MIS: every 5 red circles = 1 day's salary; what is left is carried to the next month (e.g. 7 → 1 day cut, 2 carried).",
  "Advance taken from a department is recovered from the salary every month, as agreed and approved by the concerned Sir/Madam, until it is paid back.",
];
