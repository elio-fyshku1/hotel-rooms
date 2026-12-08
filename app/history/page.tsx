/**
 * History page: stays in a date range, with totals.
 * The filter is a plain GET form, so the period is kept in the URL.
 */
import { requireUser } from "@/lib/auth";
import { getSettings } from "@/lib/stays";
import { query } from "@/lib/db";
import { getHistory, HistoryRow, HISTORY_HOURS, takingsByWorker } from "@/lib/history";
import { listExpenses, listHandovers, listPayments, recentShifts } from "@/lib/shifts";
import { formatDateTime, formatDuration, formatMoney, formatTime, handoverNote, packageLabel } from "@/lib/format";
import NavBar from "@/components/NavBar";
import ShiftReportButton from "@/components/history/ShiftReportButton";

const STATUS_LABELS: Record<HistoryRow["status"], string> = {
  open: "brenda",
  closed: "mbyllur",
  cancelled: "anuluar",
};

interface HistoryPageProps {
  searchParams: Promise<{ from?: string; to?: string; room?: string; shift?: string }>;
}

/** Reads the filter from the URL, loads the stays and works out the totals. */
export default async function HistoryPage({ searchParams }: HistoryPageProps) {
  const user = await requireUser();
  const settings = await getSettings();
  const params = await searchParams;

  // Default period: today in the hotel's timezone ("sv-SE" formats as YYYY-MM-DD)
  const today = new Date().toLocaleDateString("sv-SE", { timeZone: settings.timezone });

  // Search only reaches back HISTORY_HOURS: dates before that are moved up to it
  // (getHistory applies the exact cut-off time as well)
  const cutoff = new Date(Date.now() - HISTORY_HOURS * 60 * 60 * 1000);
  const firstDay = cutoff.toLocaleDateString("sv-SE", { timeZone: settings.timezone });
  const clamp = (date: string) => (date < firstDay ? firstDay : date > today ? today : date);
  const from = clamp(params.from || today);
  const to = clamp(params.to || from);
  // Room filter: a room number from the list, anything else means all rooms
  const roomNumbers = (
    await query<{ number: string }>(
      `select number from rooms where active
        order by nullif(regexp_replace(number, '\\D', '', 'g'), '')::bigint nulls last, number`
    )
  ).map((r) => r.number);
  const room = roomNumbers.includes(params.room ?? "") ? (params.room as string) : "";

  // Shifts of the same period the search allows (to check each worker's cash)
  const shifts = await recentShifts(HISTORY_HOURS);
  // Shift filter: one of those shifts, anything else means no filter
  const shiftFilter = shifts.find((shift) => String(shift.id) === params.shift) ?? null;
  const rows = await getHistory(from, to, room || undefined, shiftFilter?.id);
  /** "3 · 01.12, 22:37 – 02.12, 09:22" */
  const shiftLabel = (shift: (typeof shifts)[number]) =>
    `${shift.user_name} · ${formatDateTime(shift.started_at, settings.timezone)} – ${
      shift.ended_at ? formatDateTime(shift.ended_at, settings.timezone) : "në turn"
    }`;
  const expenses = await listExpenses(shifts.map((shift) => shift.id));
  const payments = await listPayments(shifts.map((shift) => shift.id));
  const handovers = await listHandovers(shifts.map((shift) => shift.id));
  // Money taken by each worker in these dates: the same payments as the shift reports and emails
  const takings = await takingsByWorker(from, to);
  const takenTotal = takings.reduce((sum, worker) => sum + worker.total, 0);
  // Shortcut for amounts in the hotel currency
  const money = (amount: number) => formatMoney(amount, settings.currency);

  // Totals (cancelled stays don't count)
  const validRows = rows.filter((row) => row.status !== "cancelled");
  const revenue = validRows.reduce((sum, row) => sum + row.total, 0);
  const extras = validRows.reduce((sum, row) => sum + row.extra_charge, 0);
  const unpaid = validRows.reduce((sum, row) => sum + row.due, 0);
  const cancelledCount = rows.length - validRows.length;

  // How many stays of each package, e.g. "5 × 2 orë · 2 × Natë"
  const perPackage = new Map<string, number>();
  for (const row of validRows) perPackage.set(row.package_name, (perPackage.get(row.package_name) ?? 0) + 1);
  const packageSummary = [...perPackage.entries()].map(([name, count]) => `${count} × ${name}`).join(" · ");

  const csvQuery = new URLSearchParams({
    from,
    to,
    ...(room ? { room } : {}),
    ...(shiftFilter ? { shift: String(shiftFilter.id) } : {}),
  }).toString();

  return (
    <>
      <NavBar user={user} hotelName={settings.hotel_name} />
      <div className="container">
        {/* Filter */}
        <form className="card row align-end" style={{ marginBottom: 12 }}>
          <div>
            <label htmlFor="from">Nga</label>
            <input id="from" type="date" name="from" defaultValue={from} min={firstDay} max={today} />
          </div>
          <div>
            <label htmlFor="to">Deri</label>
            <input id="to" type="date" name="to" defaultValue={to} min={firstDay} max={today} />
          </div>
          <div style={{ width: 120 }}>
            <label htmlFor="room">Dhoma</label>
            <select id="room" name="room" defaultValue={room}>
              <option value="">Të gjitha</option>
              {roomNumbers.map((number) => (
                <option key={number} value={number}>
                  {number}
                </option>
              ))}
            </select>
          </div>
          <div style={{ width: 280 }}>
            <label htmlFor="shift">Turni</label>
            <select id="shift" name="shift" defaultValue={shiftFilter ? String(shiftFilter.id) : ""}>
              <option value="">Të gjithë (sipas datave)</option>
              {shifts.map((shift) => (
                <option key={shift.id} value={shift.id}>
                  {shiftLabel(shift)}
                </option>
              ))}
            </select>
          </div>
          <button className="btn blue">Shfaq</button>
          <span className="spacer" />
          {user.role === "admin" && (
            <a className="btn" href={`/api/history/csv?${csvQuery}`}>
              Shkarko CSV
            </a>
          )}
        </form>
        <p className="muted small" style={{ margin: "-4px 0 12px" }}>
          Kërkimi tregon vetëm {HISTORY_HOURS} orët e fundit (nga {formatDateTime(cutoff, settings.timezone)}).
        </p>

        {/* Totals */}
        <div className="grid" style={{ marginBottom: 12 }}>
          <div className="card">
            <div className="muted small">Qëndrime</div>
            <h2>{validRows.length}</h2>
            <div className="muted small">
              {packageSummary || "-"}
              {cancelledCount > 0 && ` · ${cancelledCount} të anuluara`}
            </div>
          </div>
          {shiftFilter ? (
            // One shift: the money that shift took, not the price of every stay it checked in
            <div className="card">
              <div className="muted small">Xhiro e turnit</div>
              <h2>{money(shiftFilter.cash)}</h2>
              <div className="muted small">
                {shiftFilter.payments} pagesa · në arkë {money(shiftFilter.in_drawer)}
              </div>
              {rows.some((row) => row.paid_elsewhere) && (
                <div className="muted small">Disa qëndrime i pagoi turni tjetër: shih kolonën Pagesa.</div>
              )}
            </div>
          ) : (
          <div className="card">
            <div className="muted small">Vlera e qëndrimeve</div>
            <h2>{money(revenue)}</h2>
            <div className="muted small">
              çmimi i qëndrimeve që hynë në këto data, nga të cilat shtesa {money(extras)}
            </div>
            {/* Money still to collect from guests who haven't paid */}
            {unpaid > 0 && <div className="small text-red">Pa arkëtuar: {money(unpaid)}</div>}
          </div>
          )}
          <div className="card">
            <div className="muted small">Sipas punëtorit: lekë të marra</div>
            {takings.map((worker) => (
              <div key={worker.name} className="small" style={{ marginTop: 4 }}>
                <div className="row space-between">
                  <span>{worker.name}</span>
                  <b>{money(worker.total)}</b>
                </div>
                <div className="muted">
                  {worker.payments === 1 ? "1 pagesë" : `${worker.payments} pagesa`} · regjistroi{" "}
                  {worker.check_ins === 1 ? "1 klient" : `${worker.check_ins} klientë`}
                </div>
              </div>
            ))}
            {takings.length === 0 && <div className="muted small">-</div>}
            {takings.length > 0 && (
              <div className="small muted" style={{ marginTop: 6 }}>
                Gjithsej të marra {money(takenTotal)}: pagesat e këtyre datave, si në raportet e turneve.
              </div>
            )}
          </div>
        </div>

        {/* Stay list */}
        <div className="card table-wrap" style={{ marginBottom: 12 }}>
          <h3 style={{ marginTop: 0 }}>
            Qëndrimet{room ? ` · dhoma ${room}` : ""}
            {shiftFilter ? ` · turni ${shiftLabel(shiftFilter)}` : ""} ({rows.length})
          </h3>
          {shiftFilter && (
            <p className="small" style={{ marginTop: -6 }}>
              Xhiro e turnit <b>{money(shiftFilter.cash)}</b> ({shiftFilter.payments} pagesa) · Shpenzime{" "}
              {money(shiftFilter.expenses)} · Në arkë <b>{money(shiftFilter.in_drawer)}</b>
              <span className="muted"> · qëndrimet e paguara në këtë turn ose të regjistruara nga ky turn</span>
            </p>
          )}
          <table>
            <thead>
              <tr>
                <th>Dhoma</th>
                <th>Paketa</th>
                <th>Hyrja</th>
                <th>Dalja</th>
                <th>Kohëzgjatja</th>
                <th>Çmimi</th>
                <th>Shtesë</th>
                <th>Totali</th>
                <th>Pagesa</th>
                <th>Statusi</th>
                <th>Regjistroi</th>
                <th>Paratë i mori</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id} className={row.status === "cancelled" ? "faded" : ""}>
                  <td><b>{row.room}</b></td>
                  <td><span className={`badge ${row.stay_type}`}>{packageLabel(row.package_name, row.extra_hours)}</span></td>
                  <td>{formatDateTime(row.check_in, settings.timezone)}</td>
                  <td>{formatDateTime(row.check_out, settings.timezone)}</td>
                  <td>{formatDuration(row.minutes)}</td>
                  <td>{formatMoney(row.base_price, row.currency)}</td>
                  <td>{row.extra_charge > 0 ? formatMoney(row.extra_charge, row.currency) : "-"}</td>
                  <td><b>{formatMoney(row.total, row.currency)}</b></td>
                  <td className={row.due > 0 ? "text-red" : ""}>
                    {row.status === "cancelled" ? "-" : row.due > 0 ? `Pa paguar ${formatMoney(row.due, row.currency)}` : "Paguar"}
                    {/* Shift filter: the part this shift took */}
                    {shiftFilter && row.status !== "cancelled" && (row.paid_in_shift ?? 0) > 0 && (
                      <div className="small">në këtë turn {formatMoney(row.paid_in_shift ?? 0, row.currency)}</div>
                    )}
                  </td>
                  <td><span className={`badge ${row.status}`}>{STATUS_LABELS[row.status]}</span></td>
                  <td className="small">
                    {row.checked_in_by}
                    {row.checked_out_by && row.checked_out_by !== row.checked_in_by && (
                      <div className="muted">dalja: {row.checked_out_by}</div>
                    )}
                  </td>
                  <td className="small">
                    {/* Who took the money, payment by payment (as in the shift reports) */}
                    {row.status === "cancelled"
                      ? "-"
                      : row.payments.map((payment, index) => (
                          <div key={index}>
                            {payment.name} · {formatMoney(payment.amount, row.currency)}{" "}
                            <span className="muted">({formatTime(payment.at, settings.timezone)})</span>
                          </div>
                        ))}
                    {row.status !== "cancelled" && row.due > 0 && (
                      <div className="text-red">pa paguar {formatMoney(row.due, row.currency)}</div>
                    )}
                  </td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={12} className="muted">Nuk ka qëndrime në këtë periudhë.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
        {/* Shifts: from login to logout, with the money each worker took */}
        {shifts.length > 0 && (
          <div className="card table-wrap" style={{ marginBottom: 12 }}>
            <h3>Turnet</h3>
            <table>
              <thead>
                <tr>
                  <th>Punëtori</th>
                  <th>Fillimi</th>
                  <th>Mbarimi</th>
                  <th className="text-right">Xhiro</th>
                  <th className="text-right">Pagesa</th>
                  <th className="text-right">Shpenzime</th>
                  <th className="text-right">Në arkë</th>
                  {user.role === "admin" && <th />}
                </tr>
              </thead>
              <tbody>
                {shifts.map((shift) => {
                  const shiftExpenses = expenses.filter((expense) => expense.shift_id === shift.id);
                  const shiftPayments = payments.filter((payment) => payment.shift_id === shift.id);
                  const shiftHandovers = handovers.filter((stay) => stay.shift_id === shift.id);
                  return [
                    <tr key={shift.id}>
                      <td>{shift.user_name}</td>
                      <td>{formatDateTime(shift.started_at, settings.timezone)}</td>
                      <td>
                        {shift.ended_at ? formatDateTime(shift.ended_at, settings.timezone) : <span className="badge open">në turn</span>}
                        {shift.ended_by === "next_login" && <span className="muted small"> (nuk doli, u mbyll nga turni tjetër)</span>}
                      </td>
                      <td className="text-right">{money(shift.cash)}</td>
                      <td className="text-right">{shift.payments}</td>
                      <td className="text-right">{shift.expenses > 0 ? `− ${money(shift.expenses)}` : "-"}</td>
                      <td className="text-right">
                        <strong>{money(shift.in_drawer)}</strong>
                      </td>
                      {user.role === "admin" && (
                        <td className="text-right">
                          <ShiftReportButton shift={shift} currency={settings.currency} timezone={settings.timezone} />
                        </td>
                      )}
                    </tr>,
                    // Under the shift: each payment (tap to open), rooms checked in here but paid
                    // elsewhere or not yet, and what was spent (removed ones crossed out)
                    (shiftPayments.length > 0 || shiftHandovers.length > 0 || shiftExpenses.length > 0) && (
                      <tr key={`${shift.id}-details`} className="expense-detail">
                        <td colSpan={8} className="small muted">
                          {shiftPayments.length > 0 && (
                            <details>
                              <summary style={{ cursor: "pointer" }}>Pagesat ({shift.payments})</summary>
                              <div style={{ margin: "4px 0 6px" }}>
                                {shiftPayments.map((payment, index) => {
                                  const moved = payment.moved_at
                                    ? ` (regjistruar nga ${payment.recorded_by}, kaluar këtu nga administratori)`
                                    : payment.checked_in_elsewhere
                                      ? ` (regjistruar nga ${payment.checked_in_by} në ${formatTime(payment.check_in, settings.timezone)})`
                                      : "";
                                  const text = `${formatTime(payment.at, settings.timezone)} Dhoma ${payment.room} ${payment.package_name} ${money(payment.amount)}${moved}`;
                                  return (
                                    <span key={payment.id}>
                                      {index > 0 && " · "}
                                      {payment.stay_status === "cancelled" ? <s title="Anuluar, nuk numërohet">{text}</s> : text}
                                    </span>
                                  );
                                })}
                              </div>
                            </details>
                          )}
                          {shiftHandovers.length > 0 && (
                            <div style={{ margin: "2px 0 6px" }}>
                              Regjistruar në këtë turn, pa u paguar këtu:{" "}
                              {shiftHandovers.map((stay, index) => (
                                <span key={stay.stay_id} className={stay.due > 0 ? "text-red" : ""}>
                                  {index > 0 && " · "}
                                  {formatTime(stay.check_in, settings.timezone)} Dhoma {stay.room} {stay.package_name} (
                                  {money(stay.total)}): {handoverNote(stay, settings.timezone, settings.currency)}
                                </span>
                              ))}
                            </div>
                          )}
                          {shiftExpenses.length > 0 && "Shpenzime: "}
                          {shiftExpenses.map((expense, index) => (
                            <span key={expense.id}>
                              {index > 0 && " · "}
                              {expense.removed_at ? (
                                <s title={`Fshirë nga ${expense.removed_by_name}`}>
                                  {formatTime(expense.at, settings.timezone)} {expense.note} {money(expense.amount)}
                                </s>
                              ) : (
                                `${formatTime(expense.at, settings.timezone)} ${expense.note} ${money(expense.amount)}`
                              )}
                            </span>
                          ))}
                        </td>
                      </tr>
                    ),
                  ];
                })}
              </tbody>
            </table>
          </div>
        )}

      </div>
    </>
  );
}
