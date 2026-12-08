/**
 * GET /api/shift/report?shift=<id>
 * The payments, expenses and unpaid check-ins of one shift, for the shift report.
 * A worker can read only their own shifts; the admin any, and also gets the
 * recent shifts a payment can be moved to.
 */
import { NextResponse } from "next/server";
import { requireApiUser } from "@/lib/auth";
import { query } from "@/lib/db";
import { UserError, withErrorHandling } from "@/lib/errors";
import { HISTORY_HOURS } from "@/lib/history";
import { listExpenses, listHandovers, listPayments, recentShifts } from "@/lib/shifts";

export const GET = withErrorHandling(async (request: Request) => {
  const user = await requireApiUser();
  if (user instanceof NextResponse) return user;

  const shiftId = Number(new URL(request.url).searchParams.get("shift"));
  if (!shiftId) throw new UserError("Mungon turni.");
  if (user.role !== "admin") {
    const own = await query(`select 1 from shifts where id = $1 and user_id = $2`, [shiftId, user.id]);
    if (own.length === 0) return NextResponse.json({ error: "Vetëm për administratorët." }, { status: 403 });
  }
  const [payments, expenses, handovers] = await Promise.all([
    listPayments([shiftId]),
    listExpenses([shiftId]),
    listHandovers([shiftId]),
  ]);
  const shifts =
    user.role === "admin"
      ? (await recentShifts(HISTORY_HOURS)).filter((shift) => shift.id !== shiftId)
      : [];
  return NextResponse.json({ payments, expenses, handovers, shifts });
});
