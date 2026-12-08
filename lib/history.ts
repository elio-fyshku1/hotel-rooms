/**
 * Stay history for the History page and the CSV export.
 */
import { query } from "./db";
import { paymentInShift } from "./shifts";
import type { StayStatus, StayType, Timestamp } from "./types";

/**
 * How far back the history can be searched. Older stays stay in the
 * database, they just can't be found from the app (page or CSV).
 */
export const HISTORY_HOURS = 72;

export interface HistoryRow {
  id: number;
  room: string;
  stay_type: StayType;
  package_name: string;
  extra_hours: number;
  status: StayStatus;
  check_in: Timestamp;
  expected_out: Timestamp;
  check_out: Timestamp | null;
  minutes: number;
  base_price: number;
  extra_charge: number;
  total: number;
  paid_amount: number;
  due: number;
  currency: string;
  checked_in_by: string;
  checked_out_by: string | null;
  // Only with the shift filter: what of this stay was paid in that shift, and
  // who took the rest (another shift's worker), if anyone.
  paid_in_shift: number | null;
  paid_elsewhere: string | null;
  // Who took the money for this stay, payment by payment (the worker of the
  // shift it counts for: the one who recorded it, or the shift it was moved to)
  payments: { name: string; amount: number; at: string }[];
}

/** Money taken by each worker, as in the shift reports and emails. */
export interface WorkerTakings {
  name: string;
  total: number;
  payments: number;
  check_ins: number; // guests this worker checked in, in the same dates
}

/**
 * Stays whose check-in date (in the hotel's timezone) is between `from` and
 * `to`, both inclusive, newest first. Optionally only one room.
 * With `shiftId`, the dates are not used: the stays of that shift instead,
 * those with a payment that counts for it and those its worker checked in.
 * Never older than HISTORY_HOURS, whatever dates are asked for.
 *
 * `minutes` is the length of the stay so far for open stays.
 * `total` is 0 for cancelled stays so they don't count as revenue.
 * `due` is what the guest still owes (0 when fully paid or cancelled).
 */
export async function getHistory(from: string, to: string, room?: string, shiftId?: number): Promise<HistoryRow[]> {
  return query<HistoryRow>(
    `select s.id,
            r.number as room,
            s.stay_type,
            s.package_name,
            (select count(*)::int from stay_events e where e.stay_id = s.id and e.kind = 'extend_hour') as extra_hours,
            coalesce((
              select json_agg(json_build_object('name', coalesce(nullif(pu.full_name, ''), pu.username),
                                                'amount', e.amount, 'at', e.at) order by e.at)
                from stay_events e
                left join shifts mv on mv.id = e.moved_to_shift
                join users pu on pu.id = coalesce(mv.user_id, e.user_id)
               where e.stay_id = s.id and e.kind = 'payment'), '[]') as payments,
            s.status,
            s.check_in,
            s.expected_out,
            s.check_out,
            round(extract(epoch from (coalesce(s.check_out, now()) - s.check_in)) / 60)::int as minutes,
            s.base_price,
            s.extra_charge,
            case when s.status = 'cancelled' then 0 else s.base_price + s.extra_charge end as total,
            s.paid_amount,
            case when s.status = 'cancelled' then 0
                 else greatest(s.base_price + s.extra_charge - s.paid_amount, 0) end as due,
            s.currency,
            coalesce(nullif(user_in.full_name, ''), user_in.username)   as checked_in_by,
            coalesce(nullif(user_out.full_name, ''), user_out.username) as checked_out_by,
            case when $5::int is null then null else (
              select coalesce(sum(e.amount), 0)
                from stay_events e join shifts sh on sh.id = $5
               where e.stay_id = s.id and ${paymentInShift("e", "sh")}) end as paid_in_shift,
            case when $5::int is null then null else (
              select string_agg(distinct coalesce(nullif(u.full_name, ''), u.username), ', ')
                from stay_events e
                join shifts sh on sh.id = $5
                left join shifts mv on mv.id = e.moved_to_shift
                join users u on u.id = coalesce(mv.user_id, e.user_id)
               where e.stay_id = s.id and e.kind = 'payment' and not (${paymentInShift("e", "sh")})) end as paid_elsewhere
       from stays s
       join rooms r on r.id = s.room_id
       join settings st on st.id = 1
       left join users user_in  on user_in.id  = s.checked_in_by
       left join users user_out on user_out.id = s.checked_out_by
      where (case when $5::int is null
                  then (s.check_in at time zone st.timezone)::date between $1::date and $2::date
                  else exists (
                    select 1 from shifts sh
                     where sh.id = $5
                       and (exists (select 1 from stay_events e where e.stay_id = s.id and ${paymentInShift("e", "sh")})
                            or (s.checked_in_by = sh.user_id and s.check_in >= sh.started_at
                                and s.check_in < coalesce(sh.ended_at, now()))))
             end)
        and ($3::text is null or r.number = $3)
        and s.check_in >= now() - make_interval(hours => $4)
      order by s.check_in desc`,
    [from, to, room || null, HISTORY_HOURS, shiftId ?? null]
  );
}

/**
 * Money taken by each worker between `from` and `to` (payment dates, hotel
 * time): the same payments the shift reports and emails add up, so the sum of
 * a worker's shift emails matches this. Cancelled stays don't count. Also how
 * many guests each one checked in, in the same dates.
 */
export async function takingsByWorker(from: string, to: string): Promise<WorkerTakings[]> {
  return query<WorkerTakings>(
    `with st as (select timezone as tz from settings where id = 1),
     paid as (
       select coalesce(mv.user_id, e.user_id) as user_id, sum(e.amount) as total, count(*)::int as payments
         from stay_events e
         join stays s on s.id = e.stay_id and s.status <> 'cancelled'
         left join shifts mv on mv.id = e.moved_to_shift
         cross join st
        where e.kind = 'payment'
          and (e.at at time zone st.tz)::date between $1::date and $2::date
          and e.at >= now() - make_interval(hours => $3)
        group by 1
     ),
     checked as (
       select s.checked_in_by as user_id, count(*)::int as check_ins
         from stays s cross join st
        where s.status <> 'cancelled'
          and (s.check_in at time zone st.tz)::date between $1::date and $2::date
          and s.check_in >= now() - make_interval(hours => $3)
        group by 1
     )
     select coalesce(nullif(u.full_name, ''), u.username) as name,
            coalesce(p.total, 0) as total, coalesce(p.payments, 0) as payments, coalesce(c.check_ins, 0) as check_ins
       from users u
       left join paid p on p.user_id = u.id
       left join checked c on c.user_id = u.id
      where p.user_id is not null or c.user_id is not null
      order by total desc`,
    [from, to, HISTORY_HOURS]
  );
}
