/**
 * Worker shifts: the money taken in each one, what was spent from the cash
 * drawer, and what should be left in it.
 *
 * Opening and closing happen at login and logout. The takings of a shift are
 * worked out from the payment events of that worker between the start and
 * the end of the shift, unless the admin moved a payment to another shift
 * (the money was taken by another worker); payments of stays that were later
 * cancelled don't count (the money went back to the guest). Expenses are written by the
 * worker during the shift (supplies, small purchases). Admins don't have shifts.
 */
import { query } from "./db";
import { UserError } from "./errors";
import { WORKER_CANCEL_MINUTES } from "./types";

export interface ShiftSummary {
  id: number;
  user_name: string;
  started_at: string;
  ended_at: string | null;
  ended_by: "" | "logout" | "next_login";
  cash: number;        // takings: payments received in the shift
  payments: number;
  expenses: number;    // taken out of the drawer (removed expenses don't count)
  expense_count: number;
  in_drawer: number;   // cash - expenses: what should be in the drawer
}

/** One payment taken in a shift, with the stay it was for. */
export interface ShiftPayment {
  id: number;
  shift_id: number;
  at: string;
  amount: number;
  room: string;
  package_name: string;
  check_in: string;
  stay_status: "open" | "closed" | "cancelled"; // cancelled: the money went back, it doesn't count
  recorded_by: string;          // the account it was recorded with
  checked_in_by: string;        // who checked the guest in
  checked_in_elsewhere: boolean; // checked in by another worker or another shift
  moved_by_name: string | null; // set when the admin moved it to this shift
  moved_at: string | null;
}

export interface ShiftExpense {
  id: number;
  shift_id: number;
  user_id: number;
  user_name: string;
  at: string;
  amount: number;
  note: string;
  removed_at: string | null;
  removed_by_name: string | null;
}

// One row per shift with its cash, used by every query below
/**
 * SQL condition: payment event `e` counts for shift `sh`. Either the admin moved
 * it to that shift, or it was recorded by that shift's worker during the shift.
 */
export function paymentInShift(e: string, sh: string): string {
  return `${e}.kind = 'payment' and (coalesce(${e}.moved_to_shift = ${sh}.id, false) or (${e}.moved_to_shift is null
          and ${e}.user_id = ${sh}.user_id and ${e}.at >= ${sh}.started_at and ${e}.at < coalesce(${sh}.ended_at, now())))`;
}

const SHIFT_SUMMARY = `
  select sh.id,
         coalesce(nullif(u.full_name, ''), u.username) as user_name,
         sh.started_at, sh.ended_at, sh.ended_by,
         coalesce(sum(e.amount) filter (where st.status <> 'cancelled'), 0) as cash,
         count(e.id) filter (where st.status <> 'cancelled')::int as payments,
         (select coalesce(sum(x.amount), 0) from shift_expenses x
           where x.shift_id = sh.id and x.removed_at is null) as expenses,
         (select count(*) from shift_expenses x
           where x.shift_id = sh.id and x.removed_at is null)::int as expense_count
    from shifts sh
    join users u on u.id = sh.user_id
    left join stay_events e on ${paymentInShift("e", "sh")}
    left join stays st on st.id = e.stay_id`;

/** Shift summaries matching `where` (on sh), with what should be in the drawer. */
function summaries(where: string, params: unknown[], tail = ""): Promise<ShiftSummary[]> {
  return query<ShiftSummary>(
    `select s.*, s.cash - s.expenses as in_drawer
       from (${SHIFT_SUMMARY} where ${where} group by sh.id, u.id) s ${tail}`,
    params
  );
}

/**
 * The hotel's shift times: hour (hotel time) at which each shift starts.
 * 08:00-16:00 shift 1, 16:00-23:00 shift 2, 23:00-08:00 shift 3.
 */
export const SHIFT_START_HOURS = [8, 16, 23];

/** Minutes after a shift time ends during which its worker still continues it. */
export const SHIFT_GRACE_MINUTES = 10;

/**
 * Starts the shift of a worker who just logged in. Open shifts of other
 * workers end here (they forgot to log out). If this worker already has an
 * open shift (second device), it simply continues.
 *
 * Logging out and back in within the same shift time (e.g. both between
 * 08:00 and 16:00) doesn't start over: the worker's last shift opens again
 * with its cash. This still holds up to SHIFT_GRACE_MINUTES after the shift
 * time ends (until 16:10 for the 08:00-16:00 shift). Later, a new shift
 * starts at 0.
 *
 * Returns the shift when an earlier one was continued, for the owner's email.
 */
export async function openShift(userId: number): Promise<ShiftSummary | null> {
  await query(
    `update shifts set ended_at = now(), ended_by = 'next_login'
      where ended_at is null and user_id <> $1`,
    [userId]
  );
  const open = await query(`select 1 from shifts where user_id = $1 and ended_at is null`, [userId]);
  if (open.length > 0) return null;

  // Start of the shift time we were in SHIFT_GRACE_MINUTES ago, as a local
  // hotel time: the latest of yesterday's and today's start hours that had
  // passed by then. The last shift continues if it ended after that.
  const reopened = await query<{ id: number }>(
    `with st as (select timezone as tz from settings where id = 1),
     window_start as (
       select max(b) as at
         from st,
              unnest($2::int[]) as h,
              unnest(array[-1, 0]) as d,
              lateral (select (now() at time zone st.tz)::date + d + make_interval(hours => h) as b) x
        where b <= (now() - make_interval(mins => $3)) at time zone st.tz
     ),
     last as (
       select id, ended_at from shifts
        where user_id = $1 order by started_at desc limit 1
     )
     update shifts sh set ended_at = null, ended_by = ''
       from last, st, window_start w
      where sh.id = last.id
        and last.ended_at at time zone st.tz >= w.at
     returning sh.id`,
    [userId, SHIFT_START_HOURS, SHIFT_GRACE_MINUTES]
  );
  if (reopened.length > 0) {
    return (await summaries("sh.id = $1", [reopened[0].id]))[0];
  }

  await query(`insert into shifts (user_id) values ($1)`, [userId]);
  return null;
}

/** Ends the worker's open shift (logout) and returns its summary, if there was one. */
export async function closeShift(userId: number): Promise<ShiftSummary | null> {
  const closed = await query<{ id: number }>(
    `update shifts set ended_at = now(), ended_by = 'logout'
      where user_id = $1 and ended_at is null
     returning id`,
    [userId]
  );
  if (closed.length === 0) return null;
  return (await summaries("sh.id = $1", [closed[0].id]))[0];
}

/** The worker's open shift with the cash so far, or null (no shift open). */
export async function currentShift(userId: number): Promise<ShiftSummary | null> {
  return (await summaries("sh.user_id = $1 and sh.ended_at is null", [userId]))[0] ?? null;
}

/** The shift running now (any worker), for the admin's board; null if nobody is on shift. */
export async function runningShift(): Promise<ShiftSummary | null> {
  return (await summaries("sh.ended_at is null", [], "order by s.started_at desc limit 1"))[0] ?? null;
}

/** Shifts started in the last `hours` hours, newest first (History page). */
export async function recentShifts(hours: number): Promise<ShiftSummary[]> {
  return summaries("sh.started_at >= now() - make_interval(hours => $1)", [hours], "order by s.started_at desc");
}

/**
 * The payments that make up the takings of the given shifts, oldest first:
 * the same ones SHIFT_SUMMARY adds up (cancelled stays are listed too, marked).
 */
export async function listPayments(shiftIds: number[]): Promise<ShiftPayment[]> {
  if (shiftIds.length === 0) return [];
  return query<ShiftPayment>(
    `select sh.id as shift_id, e.id, e.at, e.amount, r.number as room, st.package_name,
            st.check_in, st.status as stay_status,
            coalesce(nullif(ru.full_name, ''), ru.username) as recorded_by,
            coalesce(nullif(ci.full_name, ''), ci.username) as checked_in_by,
            not (st.checked_in_by = sh.user_id and st.check_in >= sh.started_at
                 and st.check_in < coalesce(sh.ended_at, now())) as checked_in_elsewhere,
            coalesce(nullif(mu.full_name, ''), mu.username) as moved_by_name, e.moved_at
       from shifts sh
       join stay_events e on ${paymentInShift("e", "sh")}
       join stays st on st.id = e.stay_id
       join rooms r on r.id = st.room_id
       join users ru on ru.id = e.user_id
       left join users ci on ci.id = st.checked_in_by
       left join users mu on mu.id = e.moved_by
      where sh.id = any($1::int[])
      order by e.at`,
    [shiftIds]
  );
}

/**
 * A stay the shift's worker checked in but didn't take all the money for:
 * `paid_elsewhere` says which worker took the rest and when, `due` what the
 * guest still owes now.
 */
export interface ShiftHandover {
  shift_id: number;
  stay_id: number;
  room: string;
  package_name: string;
  check_in: string;
  total: number;
  paid_here: number;
  due: number;
  paid_elsewhere: { name: string; amount: number; at: string }[];
}

/** Stays checked in during the given shifts and not fully paid in them, oldest first. */
export async function listHandovers(shiftIds: number[]): Promise<ShiftHandover[]> {
  if (shiftIds.length === 0) return [];
  return query<ShiftHandover>(
    `select * from (
       select sh.id as shift_id, s.id as stay_id, r.number as room, s.package_name, s.check_in,
              s.base_price + s.extra_charge as total,
              (select coalesce(sum(e.amount), 0) from stay_events e
                where e.stay_id = s.id and ${paymentInShift("e", "sh")}) as paid_here,
              greatest(s.base_price + s.extra_charge - s.paid_amount, 0) as due,
              coalesce((
                select json_agg(json_build_object('name', coalesce(nullif(u.full_name, ''), u.username),
                                                  'amount', e.amount, 'at', e.at) order by e.at)
                  from stay_events e
                  left join shifts mv on mv.id = e.moved_to_shift
                  join users u on u.id = coalesce(mv.user_id, e.user_id)
                 where e.stay_id = s.id and e.kind = 'payment' and not (${paymentInShift("e", "sh")})), '[]') as paid_elsewhere
         from shifts sh
         join stays s on s.checked_in_by = sh.user_id and s.status <> 'cancelled'
                     and s.check_in >= sh.started_at and s.check_in < coalesce(sh.ended_at, now())
         join rooms r on r.id = s.room_id
        where sh.id = any($1::int[])
     ) x
     where x.paid_here < x.total
     order by x.check_in`,
    [shiftIds]
  );
}

/**
 * Admin only: counts a payment for another shift (the money was taken by
 * that shift's worker). Both shifts' takings change; who moved it and when is kept.
 */
export async function movePayment(paymentId: number, toShiftId: number, adminId: number): Promise<void> {
  const target = await query(`select 1 from shifts where id = $1`, [toShiftId]);
  if (target.length === 0) throw new UserError("Turni nuk u gjet.");
  const moved = await query(
    `update stay_events set moved_to_shift = $2, moved_by = $3, moved_at = now()
      where id = $1 and kind = 'payment' returning id`,
    [paymentId, toShiftId, adminId]
  );
  if (moved.length === 0) throw new UserError("Pagesa nuk u gjet.");
}

// ---------------------------------------------------------------------------
// Expenses
// ---------------------------------------------------------------------------

/** Expenses of the given shifts, oldest first, removed ones included. */
export async function listExpenses(shiftIds: number[]): Promise<ShiftExpense[]> {
  if (shiftIds.length === 0) return [];
  return query<ShiftExpense>(
    `select x.id, x.shift_id, x.user_id, coalesce(nullif(u.full_name, ''), u.username) as user_name,
            x.at, x.amount, x.note, x.removed_at,
            coalesce(nullif(r.full_name, ''), r.username) as removed_by_name
       from shift_expenses x
       join users u on u.id = x.user_id
       left join users r on r.id = x.removed_by
      where x.shift_id = any($1::int[])
      order by x.at`,
    [shiftIds]
  );
}

/** Writes an expense in the worker's open shift. */
export async function addExpense(userId: number, amount: number, note: string): Promise<void> {
  const text = note.trim();
  if (!Number.isFinite(amount) || amount <= 0) throw new UserError("Shkruani shumën e shpenzimit.");
  if (amount > 1_000_000) throw new UserError("Shuma është shumë e madhe.");
  if (!text) throw new UserError("Shkruani për çfarë u shpenzua.");
  if (text.length > 200) throw new UserError("Përshkrimi është shumë i gjatë (deri në 200 shkronja).");

  const shift = await currentShift(userId);
  if (!shift) throw new UserError("Turni nuk është hapur: dilni dhe hyni sërish.");
  await query(`insert into shift_expenses (shift_id, user_id, amount, note) values ($1, $2, $3, $4)`, [
    shift.id,
    userId,
    Math.round(amount * 100) / 100,
    text,
  ]);
}

/**
 * Removes an expense (it stays visible as removed). A worker can remove only
 * their own, within WORKER_CANCEL_MINUTES, while the shift is open (a typing
 * mistake); the admin can remove any.
 */
export async function removeExpense(expenseId: number, user: { id: number; role: string }): Promise<void> {
  const rows = await query<{ user_id: number; minutes: number; removed_at: string | null; shift_open: boolean }>(
    `select x.user_id, extract(epoch from now() - x.at) / 60 as minutes, x.removed_at,
            sh.ended_at is null as shift_open
       from shift_expenses x join shifts sh on sh.id = x.shift_id
      where x.id = $1`,
    [expenseId]
  );
  const expense = rows[0];
  if (!expense) throw new UserError("Shpenzimi nuk u gjet.");
  if (expense.removed_at) throw new UserError("Ky shpenzim është fshirë tashmë.");
  if (user.role !== "admin") {
    if (expense.user_id !== user.id || !expense.shift_open) {
      throw new UserError("Këtë shpenzim mund ta fshijë vetëm administratori.");
    }
    if (expense.minutes > WORKER_CANCEL_MINUTES) {
      throw new UserError(`Pas ${WORKER_CANCEL_MINUTES} minutash shpenzimin mund ta fshijë vetëm administratori.`);
    }
  }
  await query(`update shift_expenses set removed_at = now(), removed_by = $2 where id = $1`, [expenseId, user.id]);
}
