/** Payroll page types + helpers. Backend: services/salary.ts, services/payrollRules.ts. */
export interface CircleSum {
  cf: number;
  current: number;
  adjusted: number;
  waived: number;
  days: number;
  next: number;
}
type NumberField =
  | 'salary' | 'nps' | 'advance' | 'holdDays' | 'otherDays' | 'daysCut'
  | 'smallCircles' | 'bigCircles' | 'cfMis' | 'cfSmall' | 'cfBig' | 'adjSmall' | 'adjBig' | 'earlyComing' | 'cfEarly' | 'earlyLeaving' | 'cfLeave' | 'closeLeave' | 'leaveCut';
export type EntryPatch = Partial<Record<NumberField, number | null>> & { note?: string | null };

export interface SalaryRow {
  /** Number inside the company. */
  sl: number;
  company: string;
  personId: string | null;
  employeeId: string | null;
  name: string;
  contract: boolean;
  aliases: string | null;
  shift: string | null;
  firm: string | null;
  salary: number | null;
  paidAuto: number;
  unpaidLeave: number;
  absent: number;
  halfDays: number;
  weeklyOffs: number;
  weeklyOffDates: string[];
  misDays: number;
  otherDays: number | null;
  heldBefore: number;
  holdDays: number | null;
  /** Leave deduction typed by hand. */
  leaveCut: number | null;
  daysCut: number | null;
  nps: number | null;
  advance: number;
  present: number | null;
  payableDays: number | null;
  dayRate: number | null;
  late: number;
  wfh: number;
  attendancePct: number | null;
  noReport: number;
  toCheck: number;
  offMis: boolean;
  hasMis: boolean;
  misComplete: number;
  redCircles: number;
  misBroughtForward: number;
  misCarryForward: number;
  misNotChecked: number;
  circles: { small: CircleSum; big: CircleSum; early: { cf: number; current: number; next: number } };
  /** Leave balance; null = nothing known. */
  leave: { open: number; available: number; used: number; earned: number; close: number; autoClose: number } | null;
  earlyLeaving: number | null;
  typed: Record<'cfMis' | 'cfSmall' | 'cfBig' | 'smallCircles' | 'bigCircles' | 'adjSmall' | 'adjBig' | 'earlyComing' | 'cfEarly' | 'cfLeave' | 'closeLeave' | 'advance', number | null>;
  advanceLedger: { amount: number; start: string | null; open: number; planned: number; deduct: number; left: number; finish: string | null; history: { month: string; open: number; deduct: number; left: number }[]; items: { id: string; amount: number; recovered: number; givenOn: string | null; active: boolean; monthly: number; startMonth: string; department: string | null; approvedBy: string | null; note: string | null }[] };
  note: string | null;
  result: { approved: number; absentDays: number; freeLeave: number; fromBalance: number; owed: number; attendanceDays: number; leaveCut: number; autoLeaveCut: number; allDays: number; autoDays: number; daysCut: number; cutAmount: number | null; net: number | null };
  cells: { date: string; att: string | null; note: string | null; mis: string | null }[] | null;
}
export interface SalaryData {
  month: string;
  title: string;
  period: { from: string; to: string };
  circlePeriod: { from: string; to: string };
  links: { mis: string | null; query: string | null };
  today: string;
  isRunning: boolean;
  /** Opening figures may be typed in this month; later they are last month's closing. */
  firstMonth: boolean;
  dayDivisor: number;
  workingDays: number;
  /** Month whose late circles count in this salary. */
  circleMonth: string;
  rows: SalaryRow[];
  hidden: { personId: string; name: string }[];
  rules: string[];
  /** Column name + what it means. */
  columns: [string, string][];
  missingReports: string[];
  openHolidays: string[];
  unmatched: string[];
  misStatus: { final: boolean; text: string };
  totals: {
    people: number;
    presentToday: number | null;
    notPresentToday: string[] | null;
    redCircles: number;
    withoutSalary: number;
    salary: number;
    daysCut: number;
    approvedLeave: number;
    absent: number;
    leaveCut: number;
    cutAmount: number;
    nps: number;
    advance: number;
    net: number;
    advancePeople: number;
    advancePending: number;
    advanceBalance: number;
  };
}

export const rs = (n: number | null) => (n === null ? '—' : `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`);
export const errText = (e: unknown, fallback: string) => (e as { response?: { data?: { error?: string } } })?.response?.data?.error ?? fallback;
export const keyOf = (r: Pick<SalaryRow, 'personId' | 'employeeId'>) => r.employeeId ?? r.personId ?? '';
export const fullDate = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
export const monthYear = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
/** Last day of a month: the day its salary is for. */
export const monthEnd = (m: string) => new Date(Date.UTC(Number(m.slice(0, 4)), Number(m.slice(5, 7)), 0)).toISOString().slice(0, 10);
export const dayText = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
