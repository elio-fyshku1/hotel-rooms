"use client";
/**
 * Shift report: takings, expenses and what should be in the cash drawer,
 * with every payment that makes up the takings (time, room, package, amount,
 * and who checked the guest in when it was someone else), and the rooms this
 * shift checked in without taking the money (who took it later, or still unpaid).
 *
 * The worker on shift writes here every expense paid from the drawer
 * (supplies, small purchases for the hotel) and can remove their own within
 * 10 minutes, in case of a typing mistake. The admin sees the same report for
 * the shift running now and can remove any expense. Removed expenses stay in
 * the list, crossed out, with who removed them.
 *
 * The admin can move a payment to another shift when that shift's worker took
 * the money (e.g. it was recorded under the previous worker's account).
 */
import { useCallback, useEffect, useState } from "react";
import { WORKER_CANCEL_MINUTES } from "@/lib/types";
import type { ShiftExpense, ShiftHandover, ShiftPayment, ShiftSummary } from "@/lib/shifts";
import { formatDateTime, formatMoney, formatTime, handoverNote } from "@/lib/format";
import { sendJson } from "@/components/apiClient";

interface ShiftDialogProps {
  shift: ShiftSummary;
  isAdmin: boolean;
  currency: string;
  timezone: string;
  now: number;            // server-corrected clock, ms
  onClose: () => void;
  onChanged: () => void;  // reload the board (its totals)
}

export default function ShiftDialog({ shift, isAdmin, currency, timezone, now, onClose, onChanged }: ShiftDialogProps) {
  const [expenses, setExpenses] = useState<ShiftExpense[]>([]);
  const [payments, setPayments] = useState<ShiftPayment[]>([]);
  const [handovers, setHandovers] = useState<ShiftHandover[]>([]);
  const [otherShifts, setOtherShifts] = useState<ShiftSummary[]>([]); // admin: where a payment can go
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const money = (value: number) => formatMoney(value, currency);

  /** Loads the shift's payments and expenses. */
  const loadReport = useCallback(async () => {
    const response = await fetch(`/api/shift/report?shift=${shift.id}`, { cache: "no-store" });
    if (!response.ok) return;
    const report = await response.json();
    setPayments(report.payments);
    setHandovers(report.handovers ?? []);
    setExpenses(report.expenses);
    setOtherShifts(report.shifts ?? []);
  }, [shift.id]);

  // Load on open, and again when the totals change (a new payment on the board)
  useEffect(() => {
    loadReport();
  }, [loadReport, shift.cash, shift.payments]);

  // Esc closes the dialog
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  /** Sends a change, then reloads the list and the board. */
  async function change(body: unknown, method: "POST" | "DELETE", url = "/api/shift/expenses") {
    setBusy(true);
    setError("");
    try {
      await sendJson(url, body, method);
      await loadReport();
      onChanged();
      return true;
    } catch (err) {
      setError((err as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function handleAdd(event: React.FormEvent) {
    event.preventDefault();
    if (await change({ amount: Number(amount.replace(",", ".")), note }, "POST")) {
      setAmount("");
      setNote("");
    }
  }

  /** Label of a shift in the "move to" list: "3 · 01.12, 22:37 – 02.12, 09:22". */
  function shiftLabel(other: ShiftSummary): string {
    const end = other.ended_at ? formatDateTime(other.ended_at, timezone) : "në turn";
    return `${other.user_name} · ${formatDateTime(other.started_at, timezone)} – ${end}`;
  }

  /** Admin: counts the payment for the chosen shift, after a confirmation. */
  async function movePayment(payment: ShiftPayment, toShiftId: number) {
    const target = otherShifts.find((other) => other.id === toShiftId);
    if (!target) return;
    const question = `Ta kaloj pagesën ${money(payment.amount)} (dhoma ${payment.room}) te turni ${shiftLabel(target)}?`;
    if (window.confirm(question)) await change({ paymentId: payment.id, shiftId: toShiftId }, "POST", "/api/shift/payments");
  }

  /** Minutes the worker still has to remove their own expense (0 = no longer). */
  function minutesLeftToRemove(expense: ShiftExpense): number {
    const passed = (now - new Date(expense.at).getTime()) / 60000;
    return Math.max(0, Math.ceil(WORKER_CANCEL_MINUTES - passed));
  }

  return (
    <div className="overlay" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <div className="modal wide">
        <h2>Raporti i turnit</h2>
        <p className="muted" style={{ marginTop: -6 }}>
          {shift.user_name} · nga {formatTime(shift.started_at, timezone)}
          {shift.ended_at ? ` deri ${formatTime(shift.ended_at, timezone)}` : " (në turn)"}
        </p>

        <div className="shift-totals">
          <div>
            <div className="muted small">Xhiro</div>
            <div className="shift-amount">{money(shift.cash)}</div>
            <div className="muted small">{shift.payments === 1 ? "1 pagesë" : `${shift.payments} pagesa`}</div>
          </div>
          <div>
            <div className="muted small">Shpenzime</div>
            <div className={`shift-amount${shift.expenses > 0 ? " text-red" : ""}`}>
              {shift.expenses > 0 ? `− ${money(shift.expenses)}` : money(0)}
            </div>
            <div className="muted small">{shift.expense_count === 1 ? "1 shpenzim" : `${shift.expense_count} shpenzime`}</div>
          </div>
          <div className="in-drawer">
            <div className="muted small">Në arkë</div>
            <div className="shift-amount">{money(shift.in_drawer)}</div>
            <div className="muted small">xhiro − shpenzime</div>
          </div>
        </div>

        {/* Only the worker on shift writes expenses */}
        {!isAdmin && !shift.ended_at && (
          <form className="expense-form" onSubmit={handleAdd}>
            <div style={{ width: 130 }}>
              <label htmlFor="expense-amount">Shuma</label>
              <input
                id="expense-amount"
                inputMode="decimal"
                value={amount}
                onChange={(event) => setAmount(event.target.value)}
                placeholder="0"
                autoFocus
                autoComplete="off"
              />
            </div>
            <div style={{ flex: 1, minWidth: 180 }}>
              <label htmlFor="expense-note">Për çfarë</label>
              <input
                id="expense-note"
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder="p.sh. detergjent, ujë, çarçafë"
                maxLength={200}
                autoComplete="off"
              />
            </div>
            <button className="btn blue" disabled={busy || !amount || !note.trim()}>
              Shto shpenzimin
            </button>
          </form>
        )}
        {error && <p className="text-red small">{error}</p>}

        <h3 style={{ marginBottom: 6 }}>Pagesat ({shift.payments})</h3>
        {payments.length === 0 && <p className="muted small">Nuk ka pagesa në këtë turn.</p>}
        <div className="expense-list">
          {payments.map((payment) => (
            <div key={payment.id} className={`expense-row${payment.stay_status === "cancelled" ? " removed" : ""}`}>
              <span className="muted">{formatTime(payment.at, timezone)}</span>
              <span className="expense-note">
                <span className="expense-text">
                  Dhoma {payment.room} · {payment.package_name}
                </span>
                {payment.stay_status === "cancelled" && <span className="muted small"> (anuluar, nuk numërohet)</span>}
                {/* The guest was checked in by another worker or another shift */}
                {payment.checked_in_elsewhere && !payment.moved_at && (
                  <span className="muted small">
                    {" "}
                    · regjistruar nga {payment.checked_in_by} në {formatTime(payment.check_in, timezone)}
                  </span>
                )}
                {/* Recorded under another account and moved here by the admin */}
                {payment.moved_at && (
                  <span className="muted small">
                    {" "}
                    · regjistruar nga {payment.recorded_by}, kaluar këtu nga {payment.moved_by_name} në{" "}
                    {formatDateTime(payment.moved_at, timezone)}
                  </span>
                )}
              </span>
              <span className="expense-amount">{money(payment.amount)}</span>
              {isAdmin && otherShifts.length > 0 && payment.stay_status !== "cancelled" ? (
                <select
                  className="move-select"
                  aria-label="Kalo pagesën te një turn tjetër"
                  value=""
                  disabled={busy}
                  onChange={(event) => movePayment(payment, Number(event.target.value))}
                >
                  <option value="">Kalo te…</option>
                  {otherShifts.map((other) => (
                    <option key={other.id} value={other.id}>
                      {shiftLabel(other)}
                    </option>
                  ))}
                </select>
              ) : (
                <span />
              )}
            </div>
          ))}
        </div>

        {handovers.length > 0 && (
          <>
            <h3 style={{ marginBottom: 6 }}>Regjistruar në këtë turn, pa u paguar këtu ({handovers.length})</h3>
            <div className="expense-list">
              {handovers.map((stay) => (
                <div key={stay.stay_id} className="expense-row">
                  <span className="muted">{formatTime(stay.check_in, timezone)}</span>
                  <span className="expense-note">
                    <span className="expense-text">
                      Dhoma {stay.room} · {stay.package_name}
                    </span>
                    <span className={`small${stay.due > 0 ? " text-red" : " muted"}`}>
                      {" "}
                      · {handoverNote(stay, timezone, currency)}
                    </span>
                  </span>
                  <span className="expense-amount">{money(stay.total)}</span>
                  <span />
                </div>
              ))}
            </div>
          </>
        )}

        <h3 style={{ marginBottom: 6 }}>Shpenzimet</h3>
        {expenses.length === 0 && <p className="muted small">Nuk ka shpenzime në këtë turn.</p>}
        <div className="expense-list">
          {expenses.map((expense) => {
            const left = minutesLeftToRemove(expense);
            const canRemove = !expense.removed_at && (isAdmin || (left > 0 && !shift.ended_at));
            return (
              <div key={expense.id} className={`expense-row${expense.removed_at ? " removed" : ""}`}>
                <span className="muted">{formatTime(expense.at, timezone)}</span>
                <span className="expense-note">
                  <span className="expense-text">{expense.note}</span>
                  {expense.removed_at && (
                    <span className="muted small">
                      {" "}
                      (fshirë nga {expense.removed_by_name} në {formatTime(expense.removed_at, timezone)})
                    </span>
                  )}
                </span>
                <span className="expense-amount">{money(expense.amount)}</span>
                {canRemove ? (
                  <button
                    type="button"
                    className="btn sm"
                    disabled={busy}
                    onClick={() => change({ id: expense.id }, "DELETE")}
                  >
                    Fshi{!isAdmin && ` · ${left} min`}
                  </button>
                ) : (
                  <span />
                )}
              </div>
            );
          })}
        </div>

        <button className="btn big" style={{ marginTop: 16, width: "100%" }} onClick={onClose}>
          Mbyll
        </button>
      </div>
    </div>
  );
}
