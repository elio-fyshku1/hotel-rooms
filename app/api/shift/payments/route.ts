/**
 * POST /api/shift/payments {paymentId, shiftId}
 * Admin only: counts a payment for another shift, when the money was taken by
 * that shift's worker (e.g. recorded under the previous worker's account).
 */
import { NextResponse } from "next/server";
import { requireApiUser } from "@/lib/auth";
import { withErrorHandling } from "@/lib/errors";
import { movePayment } from "@/lib/shifts";

export const POST = withErrorHandling(async (request: Request) => {
  const user = await requireApiUser(true);
  if (user instanceof NextResponse) return user;

  const body = await request.json().catch(() => ({}));
  await movePayment(Number(body.paymentId), Number(body.shiftId), user.id);
  return NextResponse.json({ ok: true });
});
