/**
 * Expenses paid from the cash drawer during a shift.
 *
 *   GET    ?shift=<id>        the shift's expenses (a worker: only their own shift)
 *   POST   {amount, note}     a worker writes an expense in their open shift
 *   DELETE {id}               removes one (worker: own, within 10 minutes; admin: any)
 */
import { NextResponse } from "next/server";
import { requireApiUser } from "@/lib/auth";
import { query } from "@/lib/db";
import { UserError, withErrorHandling } from "@/lib/errors";
import { addExpense, listExpenses, removeExpense } from "@/lib/shifts";

// The expenses of one shift
export const GET = withErrorHandling(async (request: Request) => {
  const user = await requireApiUser();
  if (user instanceof NextResponse) return user;

  const shiftId = Number(new URL(request.url).searchParams.get("shift"));
  if (!shiftId) throw new UserError("Mungon turni.");
  if (user.role !== "admin") {
    const own = await query(`select 1 from shifts where id = $1 and user_id = $2`, [shiftId, user.id]);
    if (own.length === 0) return NextResponse.json({ error: "Vetëm për administratorët." }, { status: 403 });
  }
  return NextResponse.json({ expenses: await listExpenses([shiftId]) });
});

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
