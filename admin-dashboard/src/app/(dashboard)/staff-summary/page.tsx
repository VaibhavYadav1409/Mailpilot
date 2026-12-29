import { redirect } from 'next/navigation';

/** Staff Summary and Salary are one page now. */
export default function OldPage() {
  redirect('/payroll');
}
