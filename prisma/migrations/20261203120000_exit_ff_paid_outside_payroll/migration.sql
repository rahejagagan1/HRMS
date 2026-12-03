-- HR marks an exit whose F&F (incl. the exit-month salary) was paid outside
-- the monthly payroll run. /api/hr/payroll/generate skips the exit-month
-- payslip for these so the employee isn't paid twice.
ALTER TABLE "EmployeeExit" ADD COLUMN IF NOT EXISTS "ffPaidOutsidePayroll" BOOLEAN NOT NULL DEFAULT false;
