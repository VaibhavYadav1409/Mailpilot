/** Salary page types + helpers. Backend: services/salary.ts. */
export interface SalaryRow {
  personId: string | null;
  employeeId: string | null;
  name: string;
  salary: number | null;
  planned: number;
  unplanned: number;
  absent: number;
  misDays: number;
  paidLeave: number | null;
  otherDays: number | null;
  daysCut: number | null;
  nps: number | null;
  advance: number | null;
  present: number | null;
  late: number;
  halfDay: number;
  noReport: number;
  toCheck: number;
  hasMis: boolean;
  misComplete: number;
  redCircles: number;
  note: string | null;
  edited: { paidLeave: boolean; daysCut: boolean };
  result: { leaveDays: number; paidLeave: number; attendanceDays: number; autoDays: number; daysCut: number; cutAmount: number | null; net: number | null };
  cells: { date: string; att: string | null; note: string | null; mis: string | null }[] | null;
}
export interface SalaryData {
  month: string;
  title: string;
  today: string;
  isRunning: boolean;
  dayDivisor: number;
  rows: SalaryRow[];
  hidden: { personId: string; name: string }[];
  missingReports: string[];
  misStatus: { final: boolean; text: string };
  totals: { people: number; withoutSalary: number; salary: number; daysCut: number; paidLeave: number; cutAmount: number; nps: number; advance: number; net: number };
}
export type EntryPatch = Partial<Record<'salary' | 'nps' | 'advance' | 'paidLeave' | 'otherDays' | 'daysCut', number | null>> & { note?: string | null };

export const rs = (n: number | null) => (n === null ? '—' : `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`);
export const errText = (e: unknown, fallback: string) => (e as { response?: { data?: { error?: string } } })?.response?.data?.error ?? fallback;
export const keyOf = (r: Pick<SalaryRow, 'personId' | 'employeeId'>) => r.personId ?? r.employeeId ?? '';
