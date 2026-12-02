/**
 * Expenses paid from the cash drawer during a shift (read them with
 * /api/shift/report).
 *
 *   POST   {amount, note}     a worker writes an expense in their open shift
 *   DELETE {id}               removes one (worker: own, within 10 minutes; admin: any)
 */
import { NextResponse } from "next/server";
import { requireApiUser } from "@/lib/auth";
import { UserError, withErrorHandling } from "@/lib/errors";
import { addExpense, removeExpense } from "@/lib/shifts";

// Write an expense (workers only: the admin has no shift)
export const POST = withErrorHandling(async (request: Request) => {
  const user = await requireApiUser();
  if (user instanceof NextResponse) return user;
  if (user.role === "admin") throw new UserError("Shpenzimet i shënon punonjësi i turnit.");

  const body = await request.json().catch(() => ({}));
  await addExpense(user.id, Number(body.amount), String(body.note ?? ""));
  return NextResponse.json({ ok: true });
});

// Remove an expense (it stays visible as removed)
export const DELETE = withErrorHandling(async (request: Request) => {
  const user = await requireApiUser();
  if (user instanceof NextResponse) return user;

  const body = await request.json().catch(() => ({}));
  await removeExpense(Number(body.id), user);
  return NextResponse.json({ ok: true });
});
