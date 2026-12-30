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
/** Leave the company gives everyone each month: taken off approved leave + absent. */
export const FREE_LEAVE = 1;
/** Unused free leave is kept from this month on… */
export const LEAVE_EARN_FROM = "2026-12";
/** …and the balance is used for leave days by itself from this month on (before: only what HR types). */
export const LEAVE_AUTO_FROM = "2027-01";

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
  paidAuto: number;
  unpaidLeave: number;
  absent: number;
  halfDays: number;
}
export interface LeaveTyped {
  paidLeave: number | null;
  freeLeave: number | null;
  fromBalance: number | null;
}

/**
 * Leave of a month (30 Dec 2026): approved leave and absent days together. The
 * company gives 1 day as a concession, then the leave balance is used, and the
 * rest is cut — also when the leave was approved.
 */
export function splitLeave(i: Omit<LeaveDays, "present"> & LeaveTyped) {
  const leaveDays = r2(i.paidAuto + i.unpaidLeave + i.absent + i.halfDays / 2);
  const approved = Math.min(leaveDays, i.paidLeave ?? i.paidAuto);
  const absentDays = r2(leaveDays - approved);
  const freeLeave = Math.min(leaveDays, i.freeLeave ?? FREE_LEAVE);
  const fromBalance = Math.min(r2(leaveDays - freeLeave), i.fromBalance ?? 0);
  return { leaveDays, approved, absentDays, freeLeave, fromBalance, attendanceDays: r2(leaveDays - freeLeave - fromBalance) };
}

/** First month needed to know the leave balance of `month`: where HR last typed it, or where it all began. */
export const leaveStart = (typed: { month: string; cfLeave: number | null }[], month: string) =>
  typed.filter((t) => t.month <= month && t.cfLeave !== null).map((t) => t.month).sort().at(-1) ?? LEAVE_EARN_FROM;

/**
 * Leave balance for `month`. Someone who came on every working day keeps that
 * month's free leave: closing = opening − used + earned, and that is next
 * month's opening unless HR types another.
 * Below zero = more leave taken than earned: nothing can be used until earned
 * leave brings it above zero; the month's own free leave still counts.
 * null = nothing known (no attendance and nothing typed).
 */
export function leaveBalanceFor(typed: ({ month: string; cfLeave: number | null } & LeaveTyped)[], days: (month: string) => LeaveDays | null, month: string) {
  const by = new Map(typed.map((t) => [t.month, t]));
  const start = leaveStart(typed, month);
  if (month < start || (!days(month) && !by.get(start)?.cfLeave)) return null;
  let open = 0;
  for (let m = start; ; m = nextMonth(m)) {
    const t = by.get(m);
    const d = days(m);
    open = t?.cfLeave ?? open;
    const own = { paidLeave: t?.paidLeave ?? null, freeLeave: t?.freeLeave ?? null };
    const leave = { ...(d ?? { paidAuto: 0, unpaidLeave: 0, absent: 0, halfDays: 0 }), ...own };
    /** What the balance covers when HR types nothing. */
    const auto = m >= LEAVE_AUTO_FROM ? splitLeave({ ...leave, fromBalance: Math.max(0, open) }).fromBalance : 0;
    const used = splitLeave({ ...leave, fromBalance: t?.fromBalance ?? auto }).fromBalance;
    const free = own.freeLeave ?? FREE_LEAVE;
    const earned = m >= LEAVE_EARN_FROM && d && d.present > 0 && splitLeave({ ...leave, fromBalance: 0 }).leaveDays === 0 ? free : 0;
    const close = r2(open - used + earned);
    if (m >= month) return { open, available: r2(Math.max(0, open) + free), auto, used, earned, close };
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

export interface SalaryInput {
  salary: number | null;
  /** Calendar days of the month: one day's salary = salary ÷ this. */
  monthDays: number;
  /** Days covered by an advance leave application. */
  paidAuto: number;
  /** Leave without an advance application. */
  unpaidLeave: number;
  absent: number;
  halfDays: number;
  /** Weekly offs inside continuous leave. */
  weeklyOffs: number;
  misDays: number;
  smallDays: number;
  bigDays: number;
  /** Typed by HR; null = automatic. paidLeave = how many of the leave days are approved. */
  paidLeave: number | null;
  freeLeave: number | null;
  fromBalance: number | null;
  otherDays: number | null;
  /** Put on hold last month: cut now. */
  heldBefore: number;
  /** Put on hold this month: cut next month instead. */
  holdDays: number | null;
  daysCut: number | null;
  nps: number | null;
  advance: number;
}

export function computeSalary(i: SalaryInput) {
  const leave = splitLeave(i);
  const allDays = r2(leave.attendanceDays + i.weeklyOffs + i.misDays + i.smallDays + i.bigDays + (i.otherDays ?? 0) + i.heldBefore);
  const autoDays = r2(Math.max(0, allDays - (i.holdDays ?? 0)));
  const daysCut = i.daysCut ?? autoDays;
  const cutAmount = i.salary === null ? null : Math.min(i.salary, Math.round((i.salary / i.monthDays) * daysCut));
  const net = i.salary === null || cutAmount === null ? null : Math.round(i.salary - cutAmount - (i.nps ?? 0) - i.advance);
  return { ...leave, allDays, autoDays, daysCut, cutAmount, net };
}

/** What each column of the Payroll table means, in the same order — on the page and in the Excel. */
export const payrollColumns = (monthDays: number, circleMonth: string): [string, string][] => [
  ["Sl. No", "Serial number inside the company. It starts from 1 again for every company."],
  ["Original advance", "You type it. The full advance the person took."],
  ["Advance date", "You choose it. The day the advance was given."],
  ["Advance pending", "What was still to be paid back before this month's salary. If some was already paid back before MailPilot, type the pending amount here."],
  ["Deduct each month", "You type it. Cut from the salary every month until the advance is paid back. Type 0 to skip one month."],
  ["Balance", "Advance pending − this month's deduction. It becomes next month's pending."],
  ["NPS", "You type it. Cut from the salary every month."],
  ["Monthly salary", "You type it. The full salary for the month, before any cut."],
  ["Total working days", "Days in the month without Sundays, 2nd Saturday and holidays."],
  ["Payable days", "Days the person was present (late, work from home and on duty count; a half day = ½)."],
  ["Unpaid leave", "Total days cut from the salary = leave cut + weekly off cut + MIS cut + small circle cut + big circle cut + other days + hold from last month − hold. You can type your own number."],
  ["Approved leave", 'Days covered by "Advance Leave application received" on an Intimation Report. Only the 1 day concession is free; the rest is cut.'],
  ["Absent", "Days absent, or on leave without an advance application (half day = ½)."],
  ["MIS approved", "Days the MIS was filled properly."],
  ["MIS not approved (red)", "Days with a red circle: MIS not filled, or not filled properly."],
  ["MIS brought forward", "Red circles left over from last month. Automatic from January 2027; type it for December 2026 if there are any."],
  ["MIS cut", "Brought forward + this month's red circles. Every 5 = 1 day."],
  ["MIS carry forward", "Red circles left over after the cut. They are added to next month's."],
  ["Small late circles", `Brought forward + ${circleMonth} − 1 waived. Every 5 = 1 day cut; the rest is carried forward.`],
  ["Big late circles", `Brought forward + ${circleMonth} − 1 waived. Every 3 = 1 day cut; the rest is carried forward.`],
  ["Concession (free leave)", "1 day a month from the company for everyone, taken off approved leave + absent."],
  ["Leave cut", "Approved leave + absent − concession − days used from the leave balance."],
  ["Weekly off cut", "Sunday / weekly off in the middle of continuous leave."],
  ["Leave balance: opening", "Leaves pending from earlier months, without this month's free leave. Type it once; after that it comes from last month's closing balance. Below zero = more leave taken than earned."],
  ["Leave balance: available", "Leaves the person can take this month without a cut: opening balance (if above zero) + this month's free leave."],
  ["Leave balance: used", "Leave days covered by the opening balance after the concession. Automatic from January 2027; for December 2026 you type it."],
  ["Leave balance: earned", "This month's free leave, kept because the person came on every working day."],
  ["Leave balance: closing", "Opening − used + earned. It becomes next month's opening balance."],
  ["Hold from last month", "Days put on hold last month. They are cut now."],
  ["Hold", "You type it. Days not cut this month; they are cut next month by themselves."],
  ["Other days", "You type it. Extra days to cut, e.g. held from last month."],
  ["MIS sheet", "Link to the month's MIS / circle sheet (small and big circles). A new one is attached every month."],
  ["Query form", "Link to the form for queries and corrections, e.g. leave was intimated but the person came. It stays for the next months until you change it."],
  ["One day's salary", `Monthly salary ÷ ${monthDays} (days in this month).`],
  ["Amount cut", "One day's salary × unpaid leave."],
  ["Actual salary", "Monthly salary − amount cut − NPS − advance deduction."],
];

/** The rules in words — on the Payroll page and in the Excel. */
export const PAYROLL_RULES = [
  "One day's salary = monthly salary ÷ the days in that month (31, 30 or 28/29).",
  'Approved leave = days covered by "Advance Leave application received" on any Intimation Report, also when the day\'s own report lists the person.',
  "Absent = absent, or on leave without an advance application. Half day = ½ day.",
  "The company gives everyone 1 leave a month as a concession. It covers 1 day of approved leave or absence; every other day is cut, also when the leave was approved (approved 3 days = 2 days cut).",
  "Leave balance: whoever comes on every working day of a month keeps that month's free leave for later. From January 2027 leave days are covered first by the month's concession, then by the leave balance; only the rest is cut.",
  "Continuous leave over a weekly off (e.g. Saturday, Sunday, Monday): the weekly off is cut too, whether the leave is approved or not. The 1 free leave does not cover it.",
  "Hold: days put on hold are not cut this month. They are cut in the next month's salary, at that month's one-day rate.",
  "Small late circles: 1 waived a month, then 5 = 1 day's salary; what is left is carried to the next month (5 → 4 carried, 6 → 1 day).",
  "Big late circles: 1 waived a month, then 3 = 1 day's salary; what is left is carried to the next month (3 → 2 carried, 4 → 1 day).",
  "Coming at least 30 minutes early can remove small or big circles, once approved.",
  "MIS: every 5 red circles = 1 day's salary; what is left is carried to the next month (e.g. 7 → 1 day cut, 2 carried).",
  "Advance taken from a department is recovered from the salary every month, as agreed and approved by the concerned Sir/Madam, until it is paid back.",
];
