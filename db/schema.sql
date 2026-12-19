-- =============================================================================
-- Hotel room tracker - database schema (PostgreSQL 13+)
--
-- Every statement is idempotent ("if not exists" / "or replace"), so the file
-- can be applied again after an update without losing data.
-- =============================================================================


-- -----------------------------------------------------------------------------
-- users
-- People who can log in. "worker" = reception staff, "admin" = owner/manager.
-- Users are never deleted, only deactivated, so old stays keep their author.
-- -----------------------------------------------------------------------------
create table if not exists users (
  id            serial primary key,
  username      text not null unique,
  full_name     text not null default '',
  password_hash text not null,
  role          text not null default 'worker' check (role in ('admin', 'worker')),
  active        boolean not null default true,
  created_at    timestamptz not null default now()
);


-- -----------------------------------------------------------------------------
-- rooms
-- needs_cleaning is set to true when a guest checks out (if the cleaning step
-- is enabled in settings) and back to false when someone marks it as cleaned.
-- -----------------------------------------------------------------------------
create table if not exists rooms (
  id             serial primary key,
  number         text not null unique,
  floor          int,
  active         boolean not null default true,
  needs_cleaning boolean not null default false,
  created_at     timestamptz not null default now()
);


-- -----------------------------------------------------------------------------
-- key_cards
-- One row per physical room key card. "code" is whatever the reader types when
-- the card is presented: the NFC/RFID chip UID, or a barcode if one is used.
-- A room can have more than one card. Lost cards are deactivated, not deleted.
-- -----------------------------------------------------------------------------
create table if not exists key_cards (
  id         serial primary key,
  code       text not null unique,
  room_id    int not null references rooms(id) on delete cascade,
  label      text not null default '',
  active     boolean not null default true,
  created_at timestamptz not null default now()
);


-- -----------------------------------------------------------------------------
-- settings
-- Exactly one row (id = 1). Time rules, overtime and the hotel timezone.
-- The prices of the stays themselves are in the packages table.
-- -----------------------------------------------------------------------------
create table if not exists settings (
  id               int primary key default 1 check (id = 1),
  hotel_name       text not null default 'Hotel',
  currency         text not null default 'ALL',
  timezone         text not null default 'Europe/Tirane',
  night_start      time not null default '21:00',   -- check-ins from this time are "night" stays
  night_end        time not null default '06:00',   -- ...until this time in the morning
  night_checkout   time not null default '12:00',   -- night guests must leave by this time
  extra_hour_price numeric(10,2) not null default 500, -- overtime charge per started hour
  grace_minutes    int not null default 20,         -- overtime tolerated before suggesting a charge
  require_cleaning boolean not null default true    -- room waits for "cleaned" after checkout
);

insert into settings (id) values (1) on conflict (id) do nothing;


-- -----------------------------------------------------------------------------
-- packages
-- What the guest can choose when the room is given: 2, 3, 4, 5 hours, 24 hours
-- or the night. minutes = length of the stay, counted from check-in; null
-- means a night stay, which ends at settings.night_checkout the next morning.
-- Stays copy the name and price, so editing or deleting a package never
-- changes the history.
-- -----------------------------------------------------------------------------
create table if not exists packages (
  id      serial primary key,
  name    text not null,
  minutes int check (minutes > 0),
  price   numeric(10,2) not null check (price >= 0),
  sort    int not null default 0,
  active  boolean not null default true
);

-- First run with packages: create the hotel's price list. Older versions had
-- one price for "2 hours" and one for the night, in euro, so the currency and
-- the overtime price switch to lekë at the same moment.
-- Runs only once, ever: packages_seeded remembers it, so an admin who deletes
-- every package doesn't get the defaults (and lekë) back on the next update.
alter table settings add column if not exists packages_seeded boolean not null default false;
update settings set packages_seeded = true where exists (select 1 from packages);
do $$
begin
  if not (select packages_seeded from settings where id = 1) then
    insert into packages (name, minutes, price, sort) values
      ('2 orë',   120,  2000, 1),
      ('3 orë',   180,  2500, 2),
      ('4 orë',   240,  3000, 3),
      ('5 orë',   300,  3500, 4),
      ('24 orë',  1440, 4000, 5),
      ('Natë',    null, 3500, 6);
    update settings set currency = 'ALL', extra_hour_price = 500, packages_seeded = true where id = 1;
  end if;
end $$;

-- The single prices from older versions are replaced by the packages above
alter table settings drop column if exists short_price;
alter table settings drop column if exists short_minutes;
alter table settings drop column if exists night_price;


-- -----------------------------------------------------------------------------
-- stays
-- One row per guest visit, from the check-in scan to the check-out scan.
--   status = 'open'      guest is (or may still be) in the room
--   status = 'closed'    checked out normally
--   status = 'cancelled' check-in was a mistake (kept for the audit trail)
-- package_name and base_price are copied from the package chosen at check-in
-- (stay_type is 'night' for the night package, 'short' for the others);
-- extra_charge collects overtime and extensions. Prices are copied into the row so later price changes don't
-- rewrite history.
-- -----------------------------------------------------------------------------
create table if not exists stays (
  id             serial primary key,
  room_id        int not null references rooms(id),
  card_id        int references key_cards(id),
  stay_type      text not null check (stay_type in ('short', 'night')),
  status         text not null default 'open' check (status in ('open', 'closed', 'cancelled')),
  check_in       timestamptz not null default now(),
  expected_out   timestamptz not null,
  check_out      timestamptz,
  base_price     numeric(10,2) not null,
  extra_charge   numeric(10,2) not null default 0,
  currency       text not null,
  checked_in_by  int references users(id),
  checked_out_by int references users(id)
);

-- Payment. The guest can pay at check-in or at check-out, so each stay records
-- how much was collected. Still to pay = base_price + extra_charge - paid_amount.
-- Added with "add column if not exists" so existing databases get the columns too.
alter table stays add column if not exists paid_amount numeric(10,2) not null default 0;
alter table stays add column if not exists paid_at timestamptz;          -- when the last payment was taken
alter table stays add column if not exists paid_by int references users(id); -- who took it

-- Name of the package the guest chose ("3 orë", "Natë"...). Stays from before
-- packages existed were all 2 hours or a night.
alter table stays add column if not exists package_name text not null default '';
update stays set package_name = case when stay_type = 'night' then 'Natë' else '2 orë' end
 where package_name = '';

-- A room can never have two open stays at the same time, even if two
-- devices scan at the same moment.
create unique index if not exists stays_one_open_per_room on stays(room_id) where status = 'open';

-- History and reports filter by check-in date.
create index if not exists stays_check_in_idx on stays(check_in);

-- When the room went into cleaning (the guest's check-out), for the timer on
-- the board. Rooms already waiting get their last guest's check-out time.
alter table rooms add column if not exists cleaning_since timestamptz;
update rooms r set cleaning_since = coalesce(
         (select max(s.check_out) from stays s where s.room_id = r.id and s.status = 'closed'), now())
 where r.needs_cleaning and r.cleaning_since is null;


-- -----------------------------------------------------------------------------
-- stay_events
-- Audit log: every action taken on a stay, who did it and the amount involved.
-- Used to answer "who checked this room in/out and what was charged".
-- -----------------------------------------------------------------------------
create table if not exists stay_events (
  id       serial primary key,
  stay_id  int not null references stays(id) on delete cascade,
  kind     text not null,  -- check_in, check_out, payment, extend_hour, set_package, cancel
  amount   numeric(10,2) not null default 0,
  user_id  int references users(id),
  at       timestamptz not null default now(),
  note     text not null default ''
);

create index if not exists stay_events_stay_idx on stay_events(stay_id);


-- -----------------------------------------------------------------------------
-- Security: email alerts, hotel network, login history
-- -----------------------------------------------------------------------------

-- Email alerts are sent through a Gmail account (smtp_user + an app password)
-- to notify_email. The password never leaves the server.
alter table settings add column if not exists notify_email  text not null default '';
alter table settings add column if not exists smtp_user     text not null default '';
alter table settings add column if not exists smtp_password text not null default '';
alter table settings add column if not exists notify_logins boolean not null default true;
-- Public IP addresses of the hotel's internet line, one per line. When
-- workers_only_from_hotel is on, workers can use the app only from these
-- (admins can use it from anywhere).
alter table settings add column if not exists hotel_ips text not null default '';
alter table settings add column if not exists workers_only_from_hotel boolean not null default false;

-- Every login and logout: who, from which IP, and whether it was let in.
-- result: ok, logout, wrong_password, outside_hotel
create table if not exists login_log (
  id         serial primary key,
  at         timestamptz not null default now(),
  username   text not null,
  user_id    int references users(id),
  result     text not null,
  ip         text not null default '',
  user_agent text not null default '',
  from_hotel boolean not null default false
);

create index if not exists login_log_at_idx on login_log(at desc);


-- -----------------------------------------------------------------------------
-- shifts
-- A worker's shift starts when they log in and ends when they log out (or, if
-- they forgot, when the next worker logs in). The shift's cash is not stored:
-- it is the sum of the payments that worker took during the shift
-- (stay_events, kind 'payment'), so it can never disagree with the stays.
-- ended_by: 'logout' or 'next_login'
-- -----------------------------------------------------------------------------
create table if not exists shifts (
  id         serial primary key,
  user_id    int not null references users(id),
  started_at timestamptz not null default now(),
  ended_at   timestamptz,
  ended_by   text not null default ''
);

create index if not exists shifts_started_idx on shifts(started_at desc);

-- Money taken out of the cash drawer during a shift (supplies, small purchases
-- for the hotel). A removed expense keeps its row with removed_at/removed_by,
-- so the owner still sees that it was written and then taken back.
create table if not exists shift_expenses (
  id         serial primary key,
  shift_id   int not null references shifts(id) on delete cascade,
  user_id    int not null references users(id),
  at         timestamptz not null default now(),
  amount     numeric(10,2) not null check (amount > 0),
  note       text not null,
  removed_at timestamptz,
  removed_by int references users(id)
);

create index if not exists shift_expenses_shift_idx on shift_expenses(shift_id);

-- A payment counts for the shift of the worker who recorded it. When the money
-- was actually taken by another shift (e.g. recorded under the previous
-- worker's account), the admin moves it: moved_to_shift overrides that.
alter table stay_events add column if not exists moved_to_shift int references shifts(id) on delete set null;
alter table stay_events add column if not exists moved_by int references users(id);
alter table stay_events add column if not exists moved_at timestamptz;


-- =============================================================================
-- Functions
-- The time rules live in the database so they are always evaluated in the
-- hotel's timezone, no matter where the app server runs.
-- =============================================================================

-- Returns 'night' when the given moment falls inside the night window
-- (e.g. 21:00 - 06:00, which wraps past midnight), otherwise 'short'.
-- Used to suggest the night package when a room is given in the evening.
create or replace function auto_stay_type(at_ts timestamptz) returns text
language sql stable as $$
  select case
    -- Window that wraps midnight, e.g. 21:00 -> 06:00
    when s.night_start > s.night_end and (x.local_time >= s.night_start or x.local_time < s.night_end)
      then 'night'
    -- Window inside one day, e.g. 01:00 -> 05:00
    when s.night_start <= s.night_end and x.local_time >= s.night_start and x.local_time < s.night_end
      then 'night'
    else 'short'
  end
  from settings s,
       lateral (select (at_ts at time zone s.timezone)::time as local_time) x
  where s.id = 1
$$;


-- Returns the moment a stay started at from_ts has to end.
--   p_minutes set:  start + p_minutes (2 hours, 24 hours...)
--   p_minutes null: night stay, night_checkout the next day; the same day only
--                   when the guest came in the middle of the night (after
--                   midnight, before night_end), e.g. in at 01:30, out at 11:50
create or replace function stay_end(p_minutes int, from_ts timestamptz) returns timestamptz
language sql stable as $$
  select case
    when p_minutes is not null then
      from_ts + make_interval(mins => p_minutes)
    else (
      case
        -- Came after midnight, before the night ends: leave this morning
        when (from_ts at time zone s.timezone)::time < least(s.night_end, s.night_checkout)
          then (from_ts at time zone s.timezone)::date + s.night_checkout
        -- Came in the evening or during the day: leave the next day
        else (from_ts at time zone s.timezone)::date + 1 + s.night_checkout
      end
    ) at time zone s.timezone
  end
  from settings s
  where s.id = 1
$$;

-- Night stays still open that the earlier rule sent out the same day (in during
-- the day, e.g. 10:54, out at 11:50 the same day) get the right time: the next
-- day, plus any hours added with +1 orë. Only ever moves a deadline later.
update stays s
   set expected_out = stay_end(null, s.check_in)
         + make_interval(hours => (select count(*)::int from stay_events e
                                    where e.stay_id = s.id and e.kind = 'extend_hour'))
 where s.status = 'open' and s.stay_type = 'night'
   and s.expected_out < stay_end(null, s.check_in);

-- Replaced by stay_end and the packages table
drop function if exists stay_expected_out(text, timestamptz);
drop function if exists stay_price(text);
