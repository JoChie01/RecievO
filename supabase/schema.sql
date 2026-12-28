-- ============================================================================
-- ReceivO v2.1 — Complete Hardened Supabase Postgres Schema, RLS & Atomic RPCs
-- Option A + C Hybrid Architecture (Offline Pass-Around + Go Live + Silent Guest)
-- Zero USING (true) policies · Scoped QR storage constraints · Refund support
-- Column immutability triggers · Atomic cross-role RPCs · Expiry enforcement
-- ============================================================================

create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;

-- ----------------------------------------------------------------------------
-- 1. Normalized Tables
-- ----------------------------------------------------------------------------

create table if not exists public.rooms (
  id uuid primary key default gen_random_uuid(),
  room_code text not null unique check (room_code ~ '^[A-Z0-9]{6}$'),
  host_uid uuid not null references auth.users(id) on delete cascade,
  taya_participant_id uuid null,
  taya_uid uuid null references auth.users(id) on delete set null,
  title text not null default 'Barkada Receipt' check (char_length(trim(title)) between 1 and 80),
  current_step text not null default 'lobby' check (current_step in ('lobby', 'roulette', 'taya-entry', 'claiming-settle')),
  claims_locked boolean not null default false,
  tax_percent numeric(5,2) not null default 0 check (tax_percent >= 0 and tax_percent <= 100),
  service_charge_percent numeric(5,2) not null default 0 check (service_charge_percent >= 0 and service_charge_percent <= 100),
  flat_fee numeric(12,2) not null default 0 check (flat_fee >= 0 and flat_fee <= 1000000),
  discount_type text not null default 'fixed' check (discount_type in ('fixed', 'percent')),
  discount_value numeric(12,2) not null default 0 check (discount_value >= 0 and discount_value <= 1000000),
  constraint rooms_discount_bounds_chk check (discount_type <> 'percent' or discount_value <= 100),
  selected_wallet_id uuid null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '30 days')
);

create table if not exists public.participants (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid null references auth.users(id) on delete set null,
  name text not null check (char_length(trim(name)) between 1 and 40),
  is_libre boolean not null default false,
  joined_at timestamptz not null default now()
);

alter table public.rooms
  add constraint rooms_taya_participant_fk
  foreign key (taya_participant_id)
  references public.participants(id)
  on delete set null
  deferrable initially deferred;

create table if not exists public.items (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  name text not null check (char_length(trim(name)) between 1 and 80),
  qty integer not null default 1 check (qty >= 1 and qty <= 1000),
  price numeric(12,2) not null check (price >= 0 and price <= 1000000),
  split_mode text not null default 'qty' check (split_mode in ('qty', 'shared')),
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.item_claims (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  item_id uuid not null references public.items(id) on delete cascade,
  participant_id uuid not null references public.participants(id) on delete cascade,
  slots integer not null default 1 check (slots >= 1 and slots <= 1000),
  claimed_by_user_id uuid null references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  unique (item_id, participant_id)
);

create table if not exists public.room_wallets (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  label text not null check (char_length(trim(label)) between 1 and 40),
  account_details text not null check (char_length(trim(account_details)) between 1 and 120),
  fee_tag text not null default '' check (char_length(fee_tag) <= 24),
  qr_storage_path text null,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  constraint room_wallets_qr_path_scope_chk
    check (qr_storage_path is null or qr_storage_path like ('rooms/' || room_id::text || '/%'))
);

alter table public.rooms
  add constraint rooms_selected_wallet_fk
  foreign key (selected_wallet_id)
  references public.room_wallets(id)
  on delete set null
  deferrable initially deferred;

create table if not exists public.payments (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  from_participant_id uuid not null references public.participants(id) on delete cascade,
  kind text not null default 'payment' check (kind in ('payment', 'refund')),
  amount numeric(12,2) not null check (amount > 0 and amount <= 1000000),
  method text not null check (method in ('GCash', 'Maya', 'Bank Transfer', 'Cash')),
  ref_no text not null default '' check (char_length(ref_no) <= 40),
  status text not null default 'pending' check (status in ('pending', 'verified', 'declined', 'voided')),
  display_time text not null default '' check (char_length(display_time) <= 16),
  submitted_by_user_id uuid null references auth.users(id) on delete set null,
  reviewed_by_user_id uuid null references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  constraint payments_refund_status_chk
    check (kind <> 'refund' or status in ('verified', 'voided'))
);

create table if not exists public.saved_wallets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  label text not null check (char_length(trim(label)) between 1 and 40),
  account_details text not null check (char_length(trim(account_details)) between 1 and 120),
  fee_tag text not null default '' check (char_length(fee_tag) <= 24),
  qr_storage_path text null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint saved_wallets_qr_path_scope_chk
    check (qr_storage_path is null or qr_storage_path like ('users/' || user_id::text || '/%'))
);

-- ----------------------------------------------------------------------------
-- 2. Indexes (All Foreign Keys + RLS Predicates + Unique Seat Guards)
-- ----------------------------------------------------------------------------

create index if not exists rooms_host_uid_idx on public.rooms (host_uid);
create index if not exists rooms_host_expires_updated_idx on public.rooms (host_uid, expires_at desc, updated_at desc);
create index if not exists rooms_taya_uid_idx on public.rooms (taya_uid) where taya_uid is not null;
create index if not exists rooms_taya_participant_id_idx on public.rooms (taya_participant_id) where taya_participant_id is not null;
create index if not exists rooms_selected_wallet_id_idx on public.rooms (selected_wallet_id) where selected_wallet_id is not null;
create index if not exists rooms_expires_at_idx on public.rooms (expires_at);

create index if not exists participants_room_id_idx on public.participants (room_id);
create index if not exists participants_room_joined_idx on public.participants (room_id, joined_at asc);
create index if not exists participants_user_id_idx on public.participants (user_id) where user_id is not null;
create unique index if not exists participants_room_user_unique_idx on public.participants (room_id, user_id) where user_id is not null;
create unique index if not exists participants_room_lower_name_unique_idx on public.participants (room_id, lower(trim(name)));

create index if not exists items_room_id_idx on public.items (room_id);
create index if not exists items_room_sort_created_idx on public.items (room_id, sort_order asc, created_at asc);

create index if not exists item_claims_room_id_idx on public.item_claims (room_id);
create index if not exists item_claims_item_id_idx on public.item_claims (item_id);
create index if not exists item_claims_participant_id_idx on public.item_claims (participant_id);
create index if not exists item_claims_claimed_by_user_id_idx on public.item_claims (claimed_by_user_id) where claimed_by_user_id is not null;

create index if not exists room_wallets_room_id_idx on public.room_wallets (room_id);
create index if not exists room_wallets_room_sort_created_idx on public.room_wallets (room_id, sort_order asc, created_at asc);

create index if not exists payments_room_id_idx on public.payments (room_id);
create index if not exists payments_room_created_idx on public.payments (room_id, created_at asc);
create index if not exists payments_room_status_idx on public.payments (room_id, status);
create index if not exists payments_room_participant_pending_idx on public.payments (room_id, from_participant_id) where status = 'pending';
create index if not exists payments_from_participant_id_idx on public.payments (from_participant_id);
create index if not exists payments_submitted_by_user_id_idx on public.payments (submitted_by_user_id) where submitted_by_user_id is not null;
create index if not exists payments_reviewed_by_user_id_idx on public.payments (reviewed_by_user_id) where reviewed_by_user_id is not null;

create index if not exists saved_wallets_user_id_idx on public.saved_wallets (user_id);

-- ----------------------------------------------------------------------------
-- 3. Private Authorization, Guard Triggers & Utility Helpers
-- ----------------------------------------------------------------------------

create or replace function private.touch_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

create trigger rooms_touch_updated_at
  before update on public.rooms
  for each row execute function private.touch_updated_at();

create trigger item_claims_touch_updated_at
  before update on public.item_claims
  for each row execute function private.touch_updated_at();

create trigger saved_wallets_touch_updated_at
  before update on public.saved_wallets
  for each row execute function private.touch_updated_at();

-- Clear taya_uid whenever the Taya participant row is deleted (prevents ghost Taya access)
create or replace function private.participants_cleanup_taya_before_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.rooms
     set taya_participant_id = null,
         taya_uid = null
   where id = old.room_id
     and (
       taya_participant_id = old.id
       or (old.user_id is not null and taya_uid = old.user_id)
     );
  return old;
end;
$$;

create trigger participants_cleanup_taya_before_delete
  before delete on public.participants
  for each row execute function private.participants_cleanup_taya_before_delete();

-- Block direct client REST mutations of protected participant columns; force atomic RPCs
create or replace function private.participants_guard_protected_columns()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if current_user = 'authenticated' then
    if new.room_id is distinct from old.room_id then
      raise exception 'participants.room_id is immutable';
    end if;
    if new.user_id is distinct from old.user_id then
      raise exception 'Use atomic seat RPCs to bind or release participant user_id';
    end if;
    if new.is_libre is distinct from old.is_libre then
      raise exception 'Use toggle_participant_libre RPC to update Libre status';
    end if;
    if new.joined_at is distinct from old.joined_at then
      raise exception 'participants.joined_at is immutable';
    end if;
  end if;
  return new;
end;
$$;

create trigger participants_guard_protected_columns
  before update on public.participants
  for each row execute function private.participants_guard_protected_columns();

-- Block direct client REST mutations of protected room columns; allow SECURITY DEFINER RPCs
create or replace function private.rooms_guard_protected_columns()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if current_user = 'authenticated' then
    if new.host_uid is distinct from old.host_uid then
      raise exception 'host_uid is immutable';
    end if;
    if new.room_code is distinct from old.room_code then
      raise exception 'room_code is immutable';
    end if;
    if new.created_at is distinct from old.created_at then
      raise exception 'created_at is immutable';
    end if;
    if new.taya_participant_id is distinct from old.taya_participant_id
       or new.taya_uid is distinct from old.taya_uid then
      raise exception 'Use atomic RPCs to change Taya assignment';
    end if;
    if new.expires_at is distinct from old.expires_at
       and old.host_uid is distinct from (select auth.uid()) then
      raise exception 'Only the Host may extend room expiry';
    end if;
  end if;
  return new;
end;
$$;

create trigger rooms_guard_protected_columns
  before update on public.rooms
  for each row execute function private.rooms_guard_protected_columns();

-- Prevent tampering with immutable financial fields on existing payment rows
create or replace function private.payments_guard_immutable_fields()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if current_user = 'authenticated' then
    if new.room_id is distinct from old.room_id
       or new.from_participant_id is distinct from old.from_participant_id
       or new.kind is distinct from old.kind
       or new.amount is distinct from old.amount
       or new.submitted_by_user_id is distinct from old.submitted_by_user_id then
      raise exception 'Immutable payment fields cannot be modified';
    end if;
  end if;
  return new;
end;
$$;

create trigger payments_guard_immutable_fields
  before update on public.payments
  for each row execute function private.payments_guard_immutable_fields();

-- Abuse-prevention cap triggers
create or replace function private.enforce_room_host_cap()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_active_count integer;
begin
  select count(*) into v_active_count from public.rooms where host_uid = new.host_uid and expires_at > now();
  if v_active_count >= 25 then raise exception 'Maximum of 25 active live rooms per host reached' using errcode = 'P0001'; end if;
  return new;
end; $$;
create trigger rooms_enforce_host_cap before insert on public.rooms for each row execute function private.enforce_room_host_cap();

create or replace function private.enforce_participants_cap()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  select count(*) into v_count from public.participants where room_id = new.room_id;
  if v_count >= 40 then raise exception 'Room is full (maximum 40 participants)' using errcode = 'P0001'; end if;
  return new;
end; $$;
create trigger participants_enforce_cap before insert on public.participants for each row execute function private.enforce_participants_cap();

create or replace function private.enforce_items_cap()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  select count(*) into v_count from public.items where room_id = new.room_id;
  if v_count >= 150 then raise exception 'Maximum of 150 items per receipt reached' using errcode = 'P0001'; end if;
  return new;
end; $$;
create trigger items_enforce_cap before insert on public.items for each row execute function private.enforce_items_cap();

create or replace function private.items_cleanup_invalid_claims_after_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_claimed_total integer;
begin
  if new.split_mode is distinct from old.split_mode then
    delete from public.item_claims where item_id = new.id;
  elsif new.split_mode = 'qty' and new.qty < old.qty then
    select coalesce(sum(slots), 0) into v_claimed_total
      from public.item_claims
     where item_id = new.id;
    if v_claimed_total > new.qty then
      delete from public.item_claims where item_id = new.id;
    end if;
  end if;
  return new;
end;
$$;
create trigger items_cleanup_invalid_claims_after_update after update on public.items for each row execute function private.items_cleanup_invalid_claims_after_update();

create or replace function private.enforce_room_wallets_cap()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  select count(*) into v_count from public.room_wallets where room_id = new.room_id;
  if v_count >= 10 then raise exception 'Maximum of 10 payment channels per room reached' using errcode = 'P0001'; end if;
  return new;
end; $$;
create trigger room_wallets_enforce_cap before insert on public.room_wallets for each row execute function private.enforce_room_wallets_cap();

create or replace function private.enforce_saved_wallets_cap()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_count integer;
begin
  select count(*) into v_count from public.saved_wallets where user_id = new.user_id;
  if v_count >= 15 then raise exception 'Maximum of 15 saved personal wallets reached' using errcode = 'P0001'; end if;
  return new;
end; $$;
create trigger saved_wallets_enforce_cap before insert on public.saved_wallets for each row execute function private.enforce_saved_wallets_cap();

create or replace function private.is_permanent_user()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from auth.users
    where id = (select auth.uid()) and is_anonymous is false
  );
$$;

create or replace function private.room_host_uid(p_room_id uuid)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select host_uid from public.rooms where id = p_room_id;
$$;

create or replace function private.is_room_host(p_room_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.rooms r
    where r.id = p_room_id and r.host_uid = (select auth.uid())
  );
$$;

create or replace function private.is_room_taya(p_room_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.rooms r
    where r.id = p_room_id
      and r.expires_at > now()
      and (r.taya_uid = (select auth.uid()) or (r.taya_uid is null and r.host_uid = (select auth.uid())))
  );
$$;

create or replace function private.is_room_taya_or_host(p_room_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.rooms r
    where r.id = p_room_id
      and r.expires_at > now()
      and (r.taya_uid = (select auth.uid()) or r.host_uid = (select auth.uid()))
  );
$$;

create or replace function private.is_room_claims_locked(p_room_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select (claims_locked or expires_at <= now()) from public.rooms where id = p_room_id),
    true
  );
$$;

create or replace function private.is_room_member(p_room_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.rooms r
    where r.id = p_room_id
      and r.expires_at > now()
      and (
        r.host_uid = (select auth.uid())
        or exists (
          select 1 from public.participants p
          where p.room_id = r.id and p.user_id = (select auth.uid())
        )
      )
  );
$$;

create or replace function private.generate_live_room_code()
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_bytes bytea;
  v_code text;
  v_i integer;
  v_attempt integer := 0;
begin
  loop
    v_attempt := v_attempt + 1;
    if v_attempt > 20 then
      raise exception 'Could not generate unique room code';
    end if;
    v_bytes := extensions.gen_random_bytes(6);
    v_code := '';
    for v_i in 0..5 loop
      v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, v_i) % 32) + 1, 1);
    end loop;
    exit when not exists (select 1 from public.rooms r where r.room_code = v_code);
  end loop;
  return v_code;
end;
$$;

-- Scheduled/Edge-Function retention helper (NOT granted to authenticated; bounded batch)
create or replace function private.purge_expired_rooms(p_batch_limit integer default 50)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limit integer := greatest(1, least(100, coalesce(p_batch_limit, 50)));
  v_room_ids uuid[];
  v_paths text[];
  v_deleted integer := 0;
  v_remaining integer := 0;
begin
  select coalesce(array_agg(batch.id), array[]::uuid[])
    into v_room_ids
    from (
      select r.id
        from public.rooms r
       where r.expires_at <= now()
       order by r.expires_at asc
       limit v_limit
    ) as batch;

  if coalesce(array_length(v_room_ids, 1), 0) > 0 then
    select coalesce(array_agg(rw.qr_storage_path), array[]::text[])
      into v_paths
      from public.room_wallets rw
     where rw.room_id = any(v_room_ids)
       and rw.qr_storage_path is not null
       and rw.qr_storage_path like ('rooms/' || rw.room_id::text || '/%');

    delete from public.rooms where id = any(v_room_ids);
    get diagnostics v_deleted = row_count;
  else
    v_paths := array[]::text[];
  end if;

  select count(*)
    into v_remaining
    from public.rooms
   where expires_at <= now();

  return jsonb_build_object(
    'deletedRooms', v_deleted,
    'hasMore', (v_remaining > 0),
    'remainingExpired', v_remaining,
    'expiredRoomIds', to_jsonb(coalesce(v_room_ids, array[]::uuid[])),
    'storagePathsToRemove', to_jsonb(coalesce(v_paths, array[]::text[]))
  );
end;
$$;

revoke all on function private.is_permanent_user() from public, anon;
revoke all on function private.room_host_uid(uuid) from public, anon;
revoke all on function private.is_room_host(uuid) from public, anon;
revoke all on function private.is_room_taya(uuid) from public, anon;
revoke all on function private.is_room_taya_or_host(uuid) from public, anon;
revoke all on function private.is_room_claims_locked(uuid) from public, anon;
revoke all on function private.is_room_member(uuid) from public, anon;
revoke all on function private.generate_live_room_code() from public, anon;
revoke all on function private.purge_expired_rooms(integer) from public, anon, authenticated;

grant execute on function private.is_permanent_user() to authenticated;
grant execute on function private.room_host_uid(uuid) to authenticated;
grant execute on function private.is_room_host(uuid) to authenticated;
grant execute on function private.is_room_taya(uuid) to authenticated;
grant execute on function private.is_room_taya_or_host(uuid) to authenticated;
grant execute on function private.is_room_claims_locked(uuid) to authenticated;
grant execute on function private.is_room_member(uuid) to authenticated;
grant execute on function private.generate_live_room_code() to authenticated;

-- ----------------------------------------------------------------------------
-- 4. Table Privileges & Strict Row-Level Security (No USING (true))
-- ----------------------------------------------------------------------------

revoke all on public.rooms, public.participants, public.items, public.item_claims, public.room_wallets, public.payments, public.saved_wallets from anon;
grant select, insert, update, delete on public.rooms, public.participants, public.items, public.item_claims, public.room_wallets, public.payments, public.saved_wallets to authenticated;

alter table public.rooms enable row level security;
alter table public.participants enable row level security;
alter table public.items enable row level security;
alter table public.item_claims enable row level security;
alter table public.room_wallets enable row level security;
alter table public.payments enable row level security;
alter table public.saved_wallets enable row level security;

-- ROOMS
create policy "rooms_select_member" on public.rooms for select to authenticated
  using (
    expires_at > now()
    and (
      host_uid = (select auth.uid())
      or taya_uid = (select auth.uid())
      or (select private.is_room_member(id))
    )
  );

create policy "rooms_insert_permanent_host" on public.rooms for insert to authenticated
  with check ((select private.is_permanent_user()) and host_uid = (select auth.uid()));

create policy "rooms_update_host_or_taya" on public.rooms for update to authenticated
  using (expires_at > now() and (host_uid = (select auth.uid()) or taya_uid = (select auth.uid())))
  with check (
    host_uid = (select auth.uid())
    or (taya_uid = (select auth.uid()) and host_uid = (select private.room_host_uid(id)))
  );

create policy "rooms_delete_host" on public.rooms for delete to authenticated
  using (host_uid = (select auth.uid()));

-- PARTICIPANTS (Host-only direct writes; guests claim seats via claim_room_seat RPC)
create policy "participants_select_member" on public.participants for select to authenticated
  using ((select private.is_room_member(room_id)));

create policy "participants_insert_host" on public.participants for insert to authenticated
  with check ((select private.is_room_host(room_id)));

create policy "participants_update_host" on public.participants for update to authenticated
  using ((select private.is_room_host(room_id)))
  with check ((select private.is_room_host(room_id)));

create policy "participants_delete_host" on public.participants for delete to authenticated
  using ((select private.is_room_host(room_id)));

-- ITEMS (Taya or Host emergency override)
create policy "items_select_member" on public.items for select to authenticated
  using ((select private.is_room_member(room_id)));

create policy "items_insert_taya_or_host" on public.items for insert to authenticated
  with check ((select private.is_room_taya_or_host(room_id)));

create policy "items_update_taya_or_host" on public.items for update to authenticated
  using ((select private.is_room_taya_or_host(room_id)))
  with check ((select private.is_room_taya_or_host(room_id)));

create policy "items_delete_taya_or_host" on public.items for delete to authenticated
  using ((select private.is_room_taya_or_host(room_id)));

-- ITEM CLAIMS (Own seat when unlocked, or Taya/Host override)
create policy "item_claims_select_member" on public.item_claims for select to authenticated
  using ((select private.is_room_member(room_id)));

create policy "item_claims_insert_member_or_taya" on public.item_claims for insert to authenticated
  with check (
    (select private.is_room_taya_or_host(room_id))
    or (
      not (select private.is_room_claims_locked(room_id))
      and exists (
        select 1 from public.participants p
        where p.id = participant_id and p.room_id = item_claims.room_id and p.user_id = (select auth.uid())
      )
    )
  );

create policy "item_claims_update_member_or_taya" on public.item_claims for update to authenticated
  using (
    (select private.is_room_taya_or_host(room_id))
    or (
      not (select private.is_room_claims_locked(room_id))
      and exists (
        select 1 from public.participants p
        where p.id = participant_id and p.room_id = item_claims.room_id and p.user_id = (select auth.uid())
      )
    )
  )
  with check (
    (select private.is_room_taya_or_host(room_id))
    or (
      not (select private.is_room_claims_locked(room_id))
      and exists (
        select 1 from public.participants p
        where p.id = participant_id and p.room_id = item_claims.room_id and p.user_id = (select auth.uid())
      )
    )
  );

create policy "item_claims_delete_member_or_taya" on public.item_claims for delete to authenticated
  using (
    (select private.is_room_taya_or_host(room_id))
    or (
      not (select private.is_room_claims_locked(room_id))
      and exists (
        select 1 from public.participants p
        where p.id = participant_id and p.room_id = item_claims.room_id and p.user_id = (select auth.uid())
      )
    )
  );

-- ROOM WALLETS (Readable only by joined room members; writable by Taya/Host)
create policy "room_wallets_select_member" on public.room_wallets for select to authenticated
  using ((select private.is_room_member(room_id)));

create policy "room_wallets_insert_taya_or_host" on public.room_wallets for insert to authenticated
  with check ((select private.is_room_taya_or_host(room_id)));

create policy "room_wallets_update_taya_or_host" on public.room_wallets for update to authenticated
  using ((select private.is_room_taya_or_host(room_id)))
  with check ((select private.is_room_taya_or_host(room_id)));

create policy "room_wallets_delete_taya_or_host" on public.room_wallets for delete to authenticated
  using ((select private.is_room_taya_or_host(room_id)));

-- PAYMENTS (Members submit via submit_member_payment RPC; Taya/Host logs cash, refunds & reviews)
create policy "payments_select_member" on public.payments for select to authenticated
  using ((select private.is_room_member(room_id)));

create policy "payments_insert_member_or_taya" on public.payments for insert to authenticated
  with check (
    (select private.is_room_taya_or_host(room_id))
    and (
      (kind = 'payment' and status in ('pending', 'verified'))
      or (kind = 'refund' and status = 'verified' and reviewed_by_user_id = (select auth.uid()))
    )
  );

create policy "payments_update_taya_or_host" on public.payments for update to authenticated
  using ((select private.is_room_taya_or_host(room_id)))
  with check ((select private.is_room_taya_or_host(room_id)));

create policy "payments_delete_host_or_taya" on public.payments for delete to authenticated
  using ((select private.is_room_taya_or_host(room_id)));

-- SAVED WALLETS (Permanent Host Perks Only)
create policy "saved_wallets_select_owner" on public.saved_wallets for select to authenticated
  using ((select private.is_permanent_user()) and user_id = (select auth.uid()));

create policy "saved_wallets_insert_owner" on public.saved_wallets for insert to authenticated
  with check ((select private.is_permanent_user()) and user_id = (select auth.uid()));

create policy "saved_wallets_update_owner" on public.saved_wallets for update to authenticated
  using ((select private.is_permanent_user()) and user_id = (select auth.uid()))
  with check ((select private.is_permanent_user()) and user_id = (select auth.uid()));

create policy "saved_wallets_delete_owner" on public.saved_wallets for delete to authenticated
  using ((select private.is_permanent_user()) and user_id = (select auth.uid()));

-- ----------------------------------------------------------------------------
-- 5. Private QR Storage Bucket & Scoped Storage RLS (Signed URLs Only)
-- ----------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('wallet-qrs', 'wallet-qrs', false, 3145728, array['image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update
set public = false, file_size_limit = 3145728, allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp'];

create policy "wallet_qrs_user_select" on storage.objects for select to authenticated
  using (bucket_id = 'wallet-qrs' and (storage.foldername(name))[1] = 'users' and (storage.foldername(name))[2] = (select auth.uid())::text);

create policy "wallet_qrs_user_insert" on storage.objects for insert to authenticated
  with check (bucket_id = 'wallet-qrs' and (select private.is_permanent_user()) and (storage.foldername(name))[1] = 'users' and (storage.foldername(name))[2] = (select auth.uid())::text);

create policy "wallet_qrs_user_update" on storage.objects for update to authenticated
  using (bucket_id = 'wallet-qrs' and (select private.is_permanent_user()) and (storage.foldername(name))[1] = 'users' and (storage.foldername(name))[2] = (select auth.uid())::text)
  with check (bucket_id = 'wallet-qrs' and (select private.is_permanent_user()) and (storage.foldername(name))[1] = 'users' and (storage.foldername(name))[2] = (select auth.uid())::text);

create policy "wallet_qrs_user_delete" on storage.objects for delete to authenticated
  using (bucket_id = 'wallet-qrs' and (select private.is_permanent_user()) and (storage.foldername(name))[1] = 'users' and (storage.foldername(name))[2] = (select auth.uid())::text);

create policy "wallet_qrs_room_select" on storage.objects for select to authenticated
  using (
    bucket_id = 'wallet-qrs' and (storage.foldername(name))[1] = 'rooms'
    and (storage.foldername(name))[2] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and (select private.is_room_member(((storage.foldername(name))[2])::uuid))
  );

create policy "wallet_qrs_room_insert" on storage.objects for insert to authenticated
  with check (
    bucket_id = 'wallet-qrs' and (storage.foldername(name))[1] = 'rooms'
    and (storage.foldername(name))[2] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and (select private.is_room_taya(((storage.foldername(name))[2])::uuid))
  );

create policy "wallet_qrs_room_update" on storage.objects for update to authenticated
  using (
    bucket_id = 'wallet-qrs' and (storage.foldername(name))[1] = 'rooms'
    and (storage.foldername(name))[2] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and (select private.is_room_taya(((storage.foldername(name))[2])::uuid))
  )
  with check (
    bucket_id = 'wallet-qrs' and (storage.foldername(name))[1] = 'rooms'
    and (storage.foldername(name))[2] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and (select private.is_room_taya(((storage.foldername(name))[2])::uuid))
  );

create policy "wallet_qrs_room_delete" on storage.objects for delete to authenticated
  using (
    bucket_id = 'wallet-qrs' and (storage.foldername(name))[1] = 'rooms'
    and (storage.foldername(name))[2] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and (select private.is_room_taya(((storage.foldername(name))[2])::uuid))
  );

create policy "wallet_qrs_room_host_all" on storage.objects for all to authenticated
  using (
    bucket_id = 'wallet-qrs' and (storage.foldername(name))[1] = 'rooms'
    and (storage.foldername(name))[2] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and (select private.is_room_host(((storage.foldername(name))[2])::uuid))
  )
  with check (
    bucket_id = 'wallet-qrs' and (storage.foldername(name))[1] = 'rooms'
    and (storage.foldername(name))[2] ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and (select private.is_room_host(((storage.foldername(name))[2])::uuid))
  );

-- ----------------------------------------------------------------------------
-- 6. Atomic Concurrency-Safe RPCs
-- ----------------------------------------------------------------------------

-- Secret-code airlocks (SECURITY DEFINER — joining user is not yet a room member)
create or replace function public.lookup_room_by_code(p_room_code text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_clean_code text := upper(regexp_replace(coalesce(p_room_code, ''), '^RCV-', '', 'i'));
  v_room record;
  v_my_seat_id uuid;
  v_seats jsonb;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  if v_clean_code !~ '^[A-Z0-9]{6}$' then return null; end if;

  select id, room_code, title, current_step, host_uid, taya_participant_id
    into v_room from public.rooms
   where room_code = v_clean_code and expires_at > now() limit 1;
  if not found then return null; end if;

  select id into v_my_seat_id from public.participants
   where room_id = v_room.id and user_id = v_uid limit 1;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', p.id, 'name', p.name, 'isLibre', p.is_libre,
    'isClaimed', (p.user_id is not null), 'isMine', (p.user_id = v_uid),
    'isTaya', (p.id = v_room.taya_participant_id)
  ) order by p.joined_at asc, p.id asc), '[]'::jsonb)
  into v_seats from public.participants p where p.room_id = v_room.id;

  return jsonb_build_object(
    'roomId', v_room.id, 'roomCode', v_room.room_code, 'title', v_room.title,
    'currentStep', v_room.current_step, 'isHost', (v_room.host_uid = v_uid),
    'myParticipantId', v_my_seat_id, 'seats', v_seats
  );
end;
$$;

create or replace function public.claim_room_seat(
  p_room_code text, p_participant_id uuid default null, p_new_name text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_clean_code text := upper(regexp_replace(coalesce(p_room_code, ''), '^RCV-', '', 'i'));
  v_room record;
  v_existing_id uuid;
  v_seat record;
  v_trimmed_name text := trim(coalesce(p_new_name, ''));
  v_new_id uuid;
  v_member_count integer;
  v_needs_taya_confirm boolean := false;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;

  select id, room_code, host_uid, taya_participant_id, taya_uid into v_room
    from public.rooms where room_code = v_clean_code and expires_at > now() for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'room_not_found'); end if;

  select id into v_existing_id from public.participants
   where room_id = v_room.id and user_id = v_uid limit 1;
  if v_existing_id is not null then
    return jsonb_build_object('ok', true, 'roomId', v_room.id, 'participantId', v_existing_id, 'alreadyClaimed', true);
  end if;

  if p_participant_id is not null then
    select id, user_id into v_seat from public.participants
     where id = p_participant_id and room_id = v_room.id for update;
    if not found then return jsonb_build_object('ok', false, 'reason', 'seat_not_found'); end if;
    if v_seat.user_id is not null and v_seat.user_id <> v_uid then
      return jsonb_build_object('ok', false, 'reason', 'seat_already_taken');
    end if;
    update public.participants set user_id = v_uid where id = v_seat.id;
    if v_room.taya_participant_id = v_seat.id then
      if v_room.host_uid = v_uid then
        update public.rooms set taya_uid = v_uid where id = v_room.id;
      else
        v_needs_taya_confirm := true;
      end if;
    end if;
    return jsonb_build_object(
      'ok', true,
      'roomId', v_room.id,
      'participantId', v_seat.id,
      'alreadyClaimed', false,
      'needsTayaConfirm', v_needs_taya_confirm
    );
  end if;

  if char_length(v_trimmed_name) < 1 or char_length(v_trimmed_name) > 40 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_name');
  end if;
  select count(*) into v_member_count from public.participants where room_id = v_room.id;
  if v_member_count >= 40 then
    return jsonb_build_object('ok', false, 'reason', 'room_full');
  end if;
  if exists (select 1 from public.participants where room_id = v_room.id and lower(trim(name)) = lower(v_trimmed_name)) then
    return jsonb_build_object('ok', false, 'reason', 'duplicate_name');
  end if;

  insert into public.participants (room_id, user_id, name, is_libre)
  values (v_room.id, v_uid, v_trimmed_name, false) returning id into v_new_id;
  return jsonb_build_object('ok', true, 'roomId', v_room.id, 'participantId', v_new_id, 'alreadyClaimed', false);
end;
$$;

-- RLS-enforced SECURITY INVOKER item claiming RPC
create or replace function public.claim_qty_slot(
  p_item_id uuid, p_participant_id uuid, p_delta integer
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_item record;
  v_part record;
  v_can_manage boolean;
  v_locked boolean;
  v_current_slots integer := 0;
  v_total_claimed integer := 0;
  v_next_slots integer := 0;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  if p_delta = 0 then return jsonb_build_object('ok', true, 'slots', 0); end if;

  perform pg_advisory_xact_lock(hashtextextended(p_item_id::text, 0));

  select id, room_id, qty, split_mode into v_item from public.items where id = p_item_id;
  if not found then return jsonb_build_object('ok', false, 'reason', 'item_not_found'); end if;

  select id, room_id, user_id into v_part
    from public.participants where id = p_participant_id and room_id = v_item.room_id;
  if not found then return jsonb_build_object('ok', false, 'reason', 'participant_not_found'); end if;

  v_can_manage := private.is_room_taya_or_host(v_item.room_id);
  v_locked := private.is_room_claims_locked(v_item.room_id);

  if v_part.user_id is distinct from v_uid and not v_can_manage then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;
  if v_locked and not v_can_manage then
    return jsonb_build_object('ok', false, 'reason', 'claims_locked');
  end if;

  select coalesce(slots, 0) into v_current_slots
    from public.item_claims where item_id = v_item.id and participant_id = v_part.id for update;
  v_current_slots := coalesce(v_current_slots, 0);

  if v_item.split_mode = 'shared' then
    if p_delta > 0 then
      insert into public.item_claims (room_id, item_id, participant_id, slots, claimed_by_user_id)
      values (v_item.room_id, v_item.id, v_part.id, 1, v_uid)
      on conflict (item_id, participant_id)
      do update set slots = 1, claimed_by_user_id = v_uid, updated_at = now();
      v_next_slots := 1;
    else
      delete from public.item_claims where item_id = v_item.id and participant_id = v_part.id;
      v_next_slots := 0;
    end if;
    return jsonb_build_object('ok', true, 'slots', v_next_slots);
  end if;

  select coalesce(sum(slots), 0) into v_total_claimed from public.item_claims where item_id = v_item.id;
  if p_delta > 0 and (v_total_claimed + p_delta) > v_item.qty then
    return jsonb_build_object('ok', false, 'reason', 'item_full', 'remainingSlots', greatest(0, v_item.qty - v_total_claimed));
  end if;

  v_next_slots := greatest(0, v_current_slots + p_delta);
  if v_next_slots <= 0 then
    delete from public.item_claims where item_id = v_item.id and participant_id = v_part.id;
  else
    insert into public.item_claims (room_id, item_id, participant_id, slots, claimed_by_user_id)
    values (v_item.room_id, v_item.id, v_part.id, v_next_slots, v_uid)
    on conflict (item_id, participant_id)
    do update set slots = v_next_slots, claimed_by_user_id = v_uid, updated_at = now();
  end if;

  return jsonb_build_object(
    'ok', true, 'slots', v_next_slots,
    'remainingSlots', greatest(0, v_item.qty - (v_total_claimed - v_current_slots + v_next_slots))
  );
end;
$$;

create or replace function public.claim_item_slot(p_item_id uuid, p_participant_id uuid, p_delta integer)
returns jsonb language plpgsql security invoker set search_path = '' as $$
begin
  return public.claim_qty_slot(p_item_id, p_participant_id, p_delta);
end;
$$;

-- Atomic draft upgrade (SECURITY DEFINER so historical declined/voided payments migrate safely)
create or replace function public.upgrade_local_draft_to_live(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_room_id uuid;
  v_room_code text;
  v_title text;
  v_step text;
  v_discount_type text;
  v_discount_val numeric(12,2);
  v_host_local_id text;
  v_host_name text;
  v_taya_local_id text;
  v_selected_wallet_local_id text;
  v_p_map jsonb := '{}'::jsonb;
  v_w_map jsonb := '{}'::jsonb;
  v_p jsonb; v_it jsonb; v_cl jsonb; v_w jsonb; v_pay jsonb;
  v_new_pid uuid; v_new_iid uuid; v_new_wid uuid;
  v_host_pid uuid := null; v_taya_pid uuid := null; v_taya_uid uuid := null; v_selected_wid uuid := null;
  v_idx integer := 0;
  v_item_mode text;
  v_item_qty integer;
  v_remaining_qty integer;
  v_claim_slots integer;
  v_pay_kind text;
  v_pay_status text;
  v_payer_count integer := 0;
begin
  if v_uid is null or not private.is_permanent_user() then
    raise exception 'Only signed-in permanent hosts can create live rooms';
  end if;

  v_room_code := private.generate_live_room_code();
  v_title := left(coalesce(nullif(trim(p_payload->>'title'), ''), 'Barkada Receipt'), 80);
  v_step := coalesce(p_payload->>'currentStep', 'lobby');
  if v_step not in ('lobby', 'roulette', 'taya-entry', 'claiming-settle') then v_step := 'lobby'; end if;
  v_discount_type := coalesce(p_payload->>'discountType', 'fixed');
  if v_discount_type not in ('fixed', 'percent') then v_discount_type := 'fixed'; end if;
  v_discount_val := greatest(0, coalesce((p_payload->>'discountValue')::numeric, 0));
  if v_discount_type = 'percent' then
    v_discount_val := least(100, v_discount_val);
  end if;

  insert into public.rooms (room_code, host_uid, title, current_step, tax_percent, service_charge_percent, flat_fee, discount_type, discount_value)
  values (
    v_room_code, v_uid, v_title, v_step,
    least(100, greatest(0, coalesce((p_payload->>'taxPercent')::numeric, 0))),
    least(100, greatest(0, coalesce((p_payload->>'serviceChargePercent')::numeric, 0))),
    greatest(0, coalesce((p_payload->>'flatFee')::numeric, 0)),
    v_discount_type,
    v_discount_val
  ) returning id into v_room_id;

  v_host_local_id := p_payload->>'hostParticipantLocalId';
  v_host_name := left(coalesce(nullif(trim(p_payload->>'hostDisplayName'), ''), 'Host'), 40);
  v_taya_local_id := p_payload->>'tayaLocalId';
  v_selected_wallet_local_id := p_payload->>'selectedWalletLocalId';

  for v_p in select * from jsonb_array_elements(coalesce(p_payload->'participants', '[]'::jsonb)) loop
    insert into public.participants (room_id, user_id, name, is_libre)
    values (
      v_room_id,
      case when (v_p->>'id') = v_host_local_id and v_host_pid is null then v_uid else null end,
      left(coalesce(nullif(trim(v_p->>'name'), ''), 'Friend'), 40),
      coalesce((v_p->>'isLibre')::boolean, false)
    ) returning id into v_new_pid;
    v_p_map := v_p_map || jsonb_build_object(v_p->>'id', v_new_pid::text);
    if (v_p->>'id') = v_host_local_id and v_host_pid is null then v_host_pid := v_new_pid; end if;
    if (v_p->>'id') = v_taya_local_id and not coalesce((v_p->>'isLibre')::boolean, false) then
      v_taya_pid := v_new_pid;
      if v_new_pid = v_host_pid then v_taya_uid := v_uid; end if;
    end if;
  end loop;

  if v_host_pid is null then
    select id into v_host_pid
      from public.participants
     where room_id = v_room_id
       and lower(trim(name)) = lower(trim(v_host_name))
       and user_id is null
     limit 1;
    if v_host_pid is not null then
      update public.participants set user_id = v_uid where id = v_host_pid;
      if v_taya_pid = v_host_pid then v_taya_uid := v_uid; end if;
    else
      if exists (
        select 1 from public.participants
         where room_id = v_room_id and lower(trim(name)) = lower(trim(v_host_name))
      ) then
        v_host_name := left(v_host_name, 33) || ' (Host)';
      end if;
      insert into public.participants (room_id, user_id, name, is_libre)
      values (v_room_id, v_uid, v_host_name, false) returning id into v_host_pid;
    end if;
  end if;

  select count(*) into v_payer_count from public.participants where room_id = v_room_id and is_libre = false;
  if v_payer_count = 0 and v_host_pid is not null then
    update public.participants set is_libre = false where id = v_host_pid;
  end if;

  v_idx := 0;
  for v_it in select * from jsonb_array_elements(coalesce(p_payload->'items', '[]'::jsonb)) loop
    v_idx := v_idx + 1;
    v_item_mode := case when (v_it->>'splitMode') = 'shared' then 'shared' else 'qty' end;
    v_item_qty := case when v_item_mode = 'shared' then 1 else greatest(1, coalesce((v_it->>'qty')::integer, 1)) end;
    v_remaining_qty := v_item_qty;

    insert into public.items (room_id, name, qty, price, split_mode, sort_order)
    values (
      v_room_id, left(coalesce(nullif(trim(v_it->>'name'), ''), 'Item'), 80),
      v_item_qty,
      greatest(0, coalesce((v_it->>'price')::numeric, 0)),
      v_item_mode, v_idx
    ) returning id into v_new_iid;
    for v_cl in select * from jsonb_array_elements(coalesce(v_it->'claims', '[]'::jsonb)) loop
      if (v_p_map ? (v_cl->>'participantId')) and coalesce((v_cl->>'slots')::integer, 0) > 0 then
        if v_item_mode = 'shared' then
          insert into public.item_claims (room_id, item_id, participant_id, slots, claimed_by_user_id)
          values (v_room_id, v_new_iid, (v_p_map->>(v_cl->>'participantId'))::uuid, 1, v_uid)
          on conflict (item_id, participant_id) do nothing;
        elsif v_remaining_qty > 0 then
          v_claim_slots := least(v_remaining_qty, greatest(1, (v_cl->>'slots')::integer));
          insert into public.item_claims (room_id, item_id, participant_id, slots, claimed_by_user_id)
          values (v_room_id, v_new_iid, (v_p_map->>(v_cl->>'participantId'))::uuid, v_claim_slots, v_uid)
          on conflict (item_id, participant_id) do nothing;
          if found then
            v_remaining_qty := v_remaining_qty - v_claim_slots;
          end if;
        end if;
      end if;
    end loop;
  end loop;

  v_idx := 0;
  for v_w in select * from jsonb_array_elements(coalesce(p_payload->'tayaWallets', '[]'::jsonb)) loop
    v_idx := v_idx + 1;
    -- Always start qr_storage_path as NULL; client uploads/copies into rooms/<v_room_id>/ using walletIdMap
    insert into public.room_wallets (room_id, label, account_details, fee_tag, qr_storage_path, sort_order)
    values (
      v_room_id, left(coalesce(nullif(trim(v_w->>'label'), ''), 'Wallet'), 40),
      left(coalesce(nullif(trim(v_w->>'accountDetails'), ''), '-'), 120),
      left(coalesce(v_w->>'feeTag', ''), 24), null, v_idx
    ) returning id into v_new_wid;
    if v_w ? 'id' then
      v_w_map := v_w_map || jsonb_build_object(v_w->>'id', v_new_wid::text);
    end if;
    if (v_w->>'id') = v_selected_wallet_local_id then v_selected_wid := v_new_wid; end if;
  end loop;

  for v_pay in select * from jsonb_array_elements(coalesce(p_payload->'payments', '[]'::jsonb)) loop
    if (v_p_map ? (v_pay->>'fromParticipantId'))
       and coalesce((v_pay->>'amount')::numeric, 0) > 0
       and coalesce((v_pay->>'amount')::numeric, 0) <= 1000000 then
      v_pay_kind := case when (v_pay->>'kind') = 'refund' then 'refund' else 'payment' end;
      v_pay_status := case
        when v_pay_kind = 'refund' then 'verified'
        when (v_pay->>'status') in ('pending', 'verified', 'declined', 'voided') then (v_pay->>'status')
        else 'pending'
      end;
      insert into public.payments (
        room_id, from_participant_id, kind, amount, method, ref_no, status, display_time, submitted_by_user_id, reviewed_by_user_id
      )
      values (
        v_room_id,
        (v_p_map->>(v_pay->>'fromParticipantId'))::uuid,
        v_pay_kind,
        round((v_pay->>'amount')::numeric, 2),
        case when (v_pay->>'method') in ('GCash', 'Maya', 'Bank Transfer', 'Cash') then (v_pay->>'method') else 'GCash' end,
        left(coalesce(v_pay->>'refNo', ''), 40),
        v_pay_status,
        left(coalesce(v_pay->>'timestamp', ''), 12),
        v_uid,
        case when v_pay_status in ('verified', 'declined', 'voided') then v_uid else null end
      );
    end if;
  end loop;

  update public.rooms
     set taya_participant_id = v_taya_pid,
         taya_uid = v_taya_uid,
         selected_wallet_id = v_selected_wid
   where id = v_room_id;

  return jsonb_build_object(
    'ok', true,
    'roomId', v_room_id,
    'roomCode', v_room_code,
    'hostParticipantId', v_host_pid,
    'walletIdMap', v_w_map
  );
end;
$$;

-- Host releases another user's seat (SECURITY DEFINER so taya_uid clears cleanly)
create or replace function public.host_release_seat(p_room_id uuid, p_participant_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_room record;
  v_part record;
begin
  if v_uid is null or not private.is_room_host(p_room_id) then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;
  select id, taya_participant_id into v_room from public.rooms where id = p_room_id and expires_at > now() for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'room_not_found'); end if;

  select id, user_id into v_part from public.participants where id = p_participant_id and room_id = p_room_id for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'seat_not_found'); end if;
  if v_part.user_id = v_uid then return jsonb_build_object('ok', false, 'reason', 'cannot_release_host_seat'); end if;

  update public.participants set user_id = null where id = v_part.id;
  if v_room.taya_participant_id = v_part.id then
    update public.rooms set taya_uid = null where id = v_room.id;
  end if;
  return jsonb_build_object('ok', true, 'participantId', v_part.id);
end;
$$;

-- Taya or Host reassigns Taya (SECURITY DEFINER so a non-Host Taya can hand off the crown)
create or replace function public.host_reassign_taya(
  p_room_id uuid,
  p_new_taya_participant_id uuid,
  p_clear_payments boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_room record;
  v_part record;
  v_is_same_taya boolean;
  v_payment_count integer;
begin
  if v_uid is null then return jsonb_build_object('ok', false, 'reason', 'unauthenticated'); end if;
  if not private.is_room_taya_or_host(p_room_id) then return jsonb_build_object('ok', false, 'reason', 'forbidden'); end if;

  select id, taya_participant_id into v_room
    from public.rooms where id = p_room_id and expires_at > now() for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'room_not_found'); end if;

  select id, user_id, is_libre into v_part
    from public.participants
   where id = p_new_taya_participant_id and room_id = p_room_id for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'participant_not_found'); end if;
  if v_part.is_libre then return jsonb_build_object('ok', false, 'reason', 'libre_cannot_be_taya'); end if;

  v_is_same_taya := (v_room.taya_participant_id is not null and v_room.taya_participant_id = v_part.id);

  if not v_is_same_taya then
    select count(*) into v_payment_count
      from public.payments
     where room_id = p_room_id and status in ('pending', 'verified');
    if v_payment_count > 0 and not p_clear_payments then
      return jsonb_build_object('ok', false, 'reason', 'payments_exist', 'paymentCount', v_payment_count);
    end if;

    if p_clear_payments then
      delete from public.payments where room_id = p_room_id;
    end if;
  end if;

  update public.rooms
     set taya_participant_id = v_part.id,
         taya_uid = v_part.user_id
   where id = p_room_id;

  return jsonb_build_object('ok', true, 'tayaParticipantId', v_part.id, 'tayaUid', v_part.user_id);
end;
$$;

-- Atomic Libre toggle (handles non-Host Taya self-Libre + payment clearing parity)
create or replace function public.toggle_participant_libre(
  p_room_id uuid,
  p_participant_id uuid,
  p_is_libre boolean,
  p_clear_payments boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_room record;
  v_part record;
  v_other_payers integer;
  v_payment_count integer;
begin
  if v_uid is null then return jsonb_build_object('ok', false, 'reason', 'unauthenticated'); end if;
  if not private.is_room_taya_or_host(p_room_id) then return jsonb_build_object('ok', false, 'reason', 'forbidden'); end if;

  select id, taya_participant_id into v_room
    from public.rooms where id = p_room_id and expires_at > now() for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'room_not_found'); end if;

  select id, is_libre into v_part
    from public.participants where id = p_participant_id and room_id = p_room_id for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'participant_not_found'); end if;

  if p_is_libre then
    select count(*) into v_other_payers
      from public.participants
     where room_id = p_room_id and is_libre = false and id <> v_part.id;
    if v_other_payers < 1 then
      return jsonb_build_object('ok', false, 'reason', 'min_one_payer');
    end if;

    if v_room.taya_participant_id = v_part.id then
      select count(*) into v_payment_count
        from public.payments where room_id = p_room_id and status in ('pending', 'verified');
      if v_payment_count > 0 and not p_clear_payments then
        return jsonb_build_object('ok', false, 'reason', 'payments_exist', 'paymentCount', v_payment_count);
      end if;
      if p_clear_payments then
        delete from public.payments where room_id = p_room_id;
      end if;
      update public.rooms set taya_participant_id = null, taya_uid = null where id = p_room_id;
    end if;
  end if;

  update public.participants set is_libre = p_is_libre where id = v_part.id;
  return jsonb_build_object('ok', true, 'participantId', v_part.id, 'isLibre', p_is_libre);
end;
$$;

-- Atomic Host participant removal (clears taya_uid + optional room payments if target was Taya)
create or replace function public.host_remove_participant(
  p_room_id uuid,
  p_participant_id uuid,
  p_clear_payments boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_room record;
  v_part record;
  v_other_payers integer;
  v_payment_count integer;
begin
  if v_uid is null or not private.is_room_host(p_room_id) then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;

  select id, taya_participant_id into v_room
    from public.rooms where id = p_room_id and expires_at > now() for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'room_not_found'); end if;

  select id, user_id, is_libre into v_part
    from public.participants where id = p_participant_id and room_id = p_room_id for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'participant_not_found'); end if;
  if v_part.user_id = v_uid then
    return jsonb_build_object('ok', false, 'reason', 'cannot_remove_host_seat');
  end if;

  if not v_part.is_libre then
    select count(*) into v_other_payers
      from public.participants
     where room_id = p_room_id and is_libre = false and id <> v_part.id;
    if v_other_payers < 1 then
      return jsonb_build_object('ok', false, 'reason', 'min_one_payer');
    end if;
  end if;

  if v_room.taya_participant_id = v_part.id then
    select count(*) into v_payment_count
      from public.payments where room_id = p_room_id and status in ('pending', 'verified');
    if v_payment_count > 0 and not p_clear_payments then
      return jsonb_build_object('ok', false, 'reason', 'payments_exist', 'paymentCount', v_payment_count);
    end if;
    if p_clear_payments then
      delete from public.payments where room_id = p_room_id;
    end if;
    update public.rooms set taya_participant_id = null, taya_uid = null where id = p_room_id;
  end if;

  delete from public.participants where id = v_part.id;
  return jsonb_build_object('ok', true, 'participantId', v_part.id);
end;
$$;

-- Host-only latecomer addition RPC (validates duplicate/length/cap & fires Realtime INSERT)
create or replace function public.host_add_participant(
  p_room_id uuid,
  p_name text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_trimmed text := trim(coalesce(p_name, ''));
  v_member_count integer;
  v_new_id uuid;
begin
  if v_uid is null or not private.is_room_host(p_room_id) then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;

  perform 1 from public.rooms where id = p_room_id and expires_at > now() for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'room_not_found'); end if;

  if char_length(v_trimmed) < 1 or char_length(v_trimmed) > 40 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_name');
  end if;

  select count(*) into v_member_count from public.participants where room_id = p_room_id;
  if v_member_count >= 40 then return jsonb_build_object('ok', false, 'reason', 'room_full'); end if;

  if exists (select 1 from public.participants where room_id = p_room_id and lower(trim(name)) = lower(v_trimmed)) then
    return jsonb_build_object('ok', false, 'reason', 'duplicate_name');
  end if;

  insert into public.participants (room_id, user_id, name, is_libre)
  values (p_room_id, null, v_trimmed, false)
  returning id into v_new_id;

  return jsonb_build_object(
    'ok', true,
    'participant', jsonb_build_object('id', v_new_id, 'name', v_trimmed, 'isLibre', false, 'userId', null)
  );
end;
$$;

-- Host-only participant rename RPC (preserves participant ID, claims & payments)
create or replace function public.host_rename_participant(
  p_room_id uuid,
  p_participant_id uuid,
  p_new_name text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_trimmed text := trim(coalesce(p_new_name, ''));
  v_part record;
begin
  if v_uid is null or not private.is_room_host(p_room_id) then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;

  perform 1 from public.rooms where id = p_room_id and expires_at > now() for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'room_not_found'); end if;

  if char_length(v_trimmed) < 1 or char_length(v_trimmed) > 40 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_name');
  end if;

  select id, name into v_part
    from public.participants
   where id = p_participant_id and room_id = p_room_id for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'participant_not_found'); end if;

  if exists (
    select 1 from public.participants
     where room_id = p_room_id and id <> p_participant_id and lower(trim(name)) = lower(v_trimmed)
  ) then
    return jsonb_build_object('ok', false, 'reason', 'duplicate_name');
  end if;

  update public.participants set name = v_trimmed where id = p_participant_id and room_id = p_room_id;
  return jsonb_build_object('ok', true, 'participantId', p_participant_id, 'name', v_trimmed);
end;
$$;

-- Guarded Host-only removal of unclaimed/unpaid latecomer (blocks Taya, claims & active payments)
create or replace function public.host_remove_unclaimed_participant(
  p_room_id uuid,
  p_participant_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_room record;
  v_part record;
  v_other_payers integer;
begin
  if v_uid is null or not private.is_room_host(p_room_id) then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;

  select id, taya_participant_id into v_room
    from public.rooms where id = p_room_id and expires_at > now() for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'room_not_found'); end if;

  select id, user_id, is_libre into v_part
    from public.participants where id = p_participant_id and room_id = p_room_id for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'participant_not_found'); end if;

  if v_part.user_id = v_uid then return jsonb_build_object('ok', false, 'reason', 'cannot_remove_host_seat'); end if;
  if v_room.taya_participant_id = v_part.id then return jsonb_build_object('ok', false, 'reason', 'is_taya'); end if;
  if exists (select 1 from public.item_claims where room_id = p_room_id and participant_id = v_part.id and slots > 0) then
    return jsonb_build_object('ok', false, 'reason', 'has_claims');
  end if;
  if exists (select 1 from public.payments where room_id = p_room_id and from_participant_id = v_part.id and status in ('pending', 'verified')) then
    return jsonb_build_object('ok', false, 'reason', 'has_payments');
  end if;

  if not v_part.is_libre then
    select count(*) into v_other_payers
      from public.participants where room_id = p_room_id and is_libre = false and id <> v_part.id;
    if v_other_payers < 1 then return jsonb_build_object('ok', false, 'reason', 'min_one_payer'); end if;
  end if;

  delete from public.participants where id = v_part.id and room_id = p_room_id;
  return jsonb_build_object('ok', true, 'participantId', v_part.id);
end;
$$;

-- Server-validated member repayment submission (anti-spam + non-Libre/non-Taya guard)
create or replace function public.submit_member_payment(
  p_room_id uuid,
  p_from_participant_id uuid,
  p_amount numeric,
  p_method text,
  p_ref_no text default '',
  p_display_time text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_room record;
  v_part record;
  v_pending_count integer;
  v_clean_amount numeric(12,2);
  v_pay_id uuid;
begin
  if v_uid is null then return jsonb_build_object('ok', false, 'reason', 'unauthenticated'); end if;

  select id, taya_participant_id into v_room
    from public.rooms where id = p_room_id and expires_at > now();
  if not found then return jsonb_build_object('ok', false, 'reason', 'room_not_found'); end if;

  select id, user_id, is_libre into v_part
    from public.participants where id = p_from_participant_id and room_id = p_room_id;
  if not found then return jsonb_build_object('ok', false, 'reason', 'participant_not_found'); end if;

  if v_part.user_id is distinct from v_uid and not private.is_room_taya_or_host(p_room_id) then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;
  if v_part.is_libre or v_room.taya_participant_id = v_part.id then
    return jsonb_build_object('ok', false, 'reason', 'not_a_payer');
  end if;

  v_clean_amount := round(coalesce(p_amount, 0), 2);
  if v_clean_amount < 0.01 or v_clean_amount > 1000000 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_amount');
  end if;
  if p_method not in ('GCash', 'Maya', 'Bank Transfer', 'Cash') then
    return jsonb_build_object('ok', false, 'reason', 'invalid_method');
  end if;

  select count(*) into v_pending_count
    from public.payments
   where room_id = p_room_id and from_participant_id = v_part.id and status = 'pending';
  if v_pending_count >= 10 then
    return jsonb_build_object('ok', false, 'reason', 'too_many_pending');
  end if;

  insert into public.payments (
    room_id, from_participant_id, kind, amount, method, ref_no, status, display_time, submitted_by_user_id, reviewed_by_user_id
  )
  values (
    p_room_id, v_part.id, 'payment', v_clean_amount, p_method,
    left(trim(coalesce(p_ref_no, '')), 40),
    'pending',
    left(trim(coalesce(p_display_time, '')), 12),
    v_uid, null
  ) returning id into v_pay_id;

  return jsonb_build_object('ok', true, 'paymentId', v_pay_id);
end;
$$;

-- Taya/Host logs a verified refund back to an overpaid member (resolves Refund Due deadlock)
create or replace function public.log_refund(
  p_room_id uuid,
  p_participant_id uuid,
  p_amount numeric,
  p_method text,
  p_ref_no text default '',
  p_display_time text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_room record;
  v_part record;
  v_clean_amount numeric(12,2);
  v_pay_id uuid;
begin
  if v_uid is null or not private.is_room_taya_or_host(p_room_id) then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;

  select id, taya_participant_id into v_room
    from public.rooms where id = p_room_id and expires_at > now();
  if not found then return jsonb_build_object('ok', false, 'reason', 'room_not_found'); end if;

  select id into v_part
    from public.participants where id = p_participant_id and room_id = p_room_id;
  if not found then return jsonb_build_object('ok', false, 'reason', 'participant_not_found'); end if;
  if v_room.taya_participant_id = v_part.id then
    return jsonb_build_object('ok', false, 'reason', 'cannot_refund_taya');
  end if;

  v_clean_amount := round(coalesce(p_amount, 0), 2);
  if v_clean_amount < 0.01 or v_clean_amount > 1000000 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_amount');
  end if;
  if p_method not in ('GCash', 'Maya', 'Bank Transfer', 'Cash') then
    return jsonb_build_object('ok', false, 'reason', 'invalid_method');
  end if;

  insert into public.payments (
    room_id, from_participant_id, kind, amount, method, ref_no, status, display_time, submitted_by_user_id, reviewed_by_user_id
  )
  values (
    p_room_id, v_part.id, 'refund', v_clean_amount, p_method,
    left(trim(coalesce(p_ref_no, '')), 40),
    'verified',
    left(trim(coalesce(p_display_time, '')), 12),
    v_uid, v_uid
  ) returning id into v_pay_id;

  return jsonb_build_object('ok', true, 'paymentId', v_pay_id);
end;
$$;

-- Atomic Quick Equal Split (replaces items + creates shared claims in one transaction)
create or replace function public.replace_items_with_equal_split(
  p_room_id uuid,
  p_amount numeric,
  p_participant_ids uuid[]
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_clean_amount numeric(12,2);
  v_item_id uuid;
begin
  if v_uid is null or not private.is_room_taya_or_host(p_room_id) then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;

  perform 1 from public.rooms where id = p_room_id and expires_at > now() for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'room_not_found');
  end if;

  v_clean_amount := round(coalesce(p_amount, 0), 2);
  if v_clean_amount < 0.01 or v_clean_amount > 1000000 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_amount');
  end if;

  delete from public.items where room_id = p_room_id;

  insert into public.items (room_id, name, qty, price, split_mode, sort_order)
  values (p_room_id, 'Group Bill (Equal Split)', 1, v_clean_amount, 'shared', 1)
  returning id into v_item_id;

  if p_participant_ids is not null and array_length(p_participant_ids, 1) > 0 then
    insert into public.item_claims (room_id, item_id, participant_id, slots, claimed_by_user_id)
    select p_room_id, v_item_id, p.id, 1, v_uid
      from public.participants p
     where p.room_id = p_room_id
       and p.is_libre = false
       and p.id = any(p_participant_ids)
    on conflict (item_id, participant_id) do nothing;
  end if;

  return jsonb_build_object('ok', true, 'itemId', v_item_id);
end;
$$;

-- Atomic bulk claim RPCs
create or replace function public.toggle_all_shared_claims(
  p_room_id uuid, p_participant_id uuid, p_join boolean
)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_part record; v_can_manage boolean; v_locked boolean; v_affected integer := 0;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  select id, room_id, user_id into v_part from public.participants where id = p_participant_id and room_id = p_room_id;
  if not found then return jsonb_build_object('ok', false, 'reason', 'participant_not_found'); end if;
  v_can_manage := private.is_room_taya_or_host(p_room_id);
  v_locked := private.is_room_claims_locked(p_room_id);
  if v_part.user_id is distinct from v_uid and not v_can_manage then return jsonb_build_object('ok', false, 'reason', 'forbidden'); end if;
  if v_locked and not v_can_manage then return jsonb_build_object('ok', false, 'reason', 'claims_locked'); end if;
  if p_join then
    insert into public.item_claims (room_id, item_id, participant_id, slots, claimed_by_user_id)
    select p_room_id, i.id, v_part.id, 1, v_uid from public.items i where i.room_id = p_room_id and i.split_mode = 'shared'
    on conflict (item_id, participant_id) do update set slots = 1, claimed_by_user_id = v_uid, updated_at = now();
    get diagnostics v_affected = row_count;
  else
    delete from public.item_claims ic using public.items i
     where ic.item_id = i.id and ic.room_id = p_room_id and ic.participant_id = v_part.id and i.split_mode = 'shared';
    get diagnostics v_affected = row_count;
  end if;
  return jsonb_build_object('ok', true, 'affected', v_affected);
end;
$$;

create or replace function public.split_unclaimed_evenly(p_room_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_payers uuid[]; v_payer_count integer; v_cursor integer := 0; v_updated_lines integer := 0;
  v_it record; v_claimed integer; v_rem integer; v_target_pid uuid;
begin
  if v_uid is null or not private.is_room_taya_or_host(p_room_id) then return jsonb_build_object('ok', false, 'reason', 'forbidden'); end if;
  perform 1 from public.rooms where id = p_room_id and expires_at > now() for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'room_not_found'); end if;
  select array_agg(id order by joined_at asc, id asc) into v_payers from public.participants where room_id = p_room_id and is_libre = false;
  v_payer_count := coalesce(array_length(v_payers, 1), 0);
  if v_payer_count = 0 then return jsonb_build_object('ok', false, 'reason', 'no_payers'); end if;
  for v_it in select id, qty, split_mode from public.items where room_id = p_room_id order by sort_order asc, created_at asc loop
    perform pg_advisory_xact_lock(hashtextextended(v_it.id::text, 0));
    if v_it.split_mode = 'shared' then
      if not exists (select 1 from public.item_claims where item_id = v_it.id) then
        insert into public.item_claims (room_id, item_id, participant_id, slots, claimed_by_user_id)
        select p_room_id, v_it.id, pid, 1, v_uid from unnest(v_payers) as pid on conflict (item_id, participant_id) do nothing;
        v_updated_lines := v_updated_lines + 1;
      end if;
    else
      select coalesce(sum(slots), 0) into v_claimed from public.item_claims where item_id = v_it.id;
      v_rem := greatest(0, v_it.qty - v_claimed);
      if v_rem > 0 then
        v_updated_lines := v_updated_lines + 1;
        while v_rem > 0 loop
          v_target_pid := v_payers[(v_cursor % v_payer_count) + 1];
          insert into public.item_claims (room_id, item_id, participant_id, slots, claimed_by_user_id)
          values (p_room_id, v_it.id, v_target_pid, 1, v_uid)
          on conflict (item_id, participant_id) do update set slots = public.item_claims.slots + 1, claimed_by_user_id = v_uid, updated_at = now();
          v_cursor := v_cursor + 1; v_rem := v_rem - 1;
        end loop;
      end if;
    end if;
  end loop;
  return jsonb_build_object('ok', true, 'updatedLines', v_updated_lines, 'payerCount', v_payer_count);
end;
$$;

-- Service-role-only wrappers for scheduled Edge Function maintenance
create or replace function public.admin_purge_expired_rooms(p_batch_limit integer default 50)
returns jsonb language sql security definer set search_path = '' as $$
  select private.purge_expired_rooms(p_batch_limit);
$$;

create or replace function public.admin_list_stale_anon_users(p_limit integer default 100)
returns uuid[] language sql security definer set search_path = '' as $$
  select coalesce(array_agg(u.id), array[]::uuid[]) from (
    select au.id from auth.users au
     where au.is_anonymous is true and au.created_at < (now() - interval '30 days')
       and not exists (select 1 from public.participants p where p.user_id = au.id)
       and not exists (select 1 from public.rooms r where r.host_uid = au.id)
     order by au.created_at asc limit greatest(1, least(500, coalesce(p_limit, 100)))
  ) u;
$$;

revoke all on function public.admin_purge_expired_rooms(integer) from public, anon, authenticated;
grant execute on function public.admin_purge_expired_rooms(integer) to service_role;
revoke all on function public.admin_list_stale_anon_users(integer) from public, anon, authenticated;
grant execute on function public.admin_list_stale_anon_users(integer) to service_role;
revoke all on function public.toggle_all_shared_claims(uuid, uuid, boolean) from public, anon;
revoke all on function public.split_unclaimed_evenly(uuid) from public, anon;
grant execute on function public.toggle_all_shared_claims(uuid, uuid, boolean) to authenticated;
grant execute on function public.split_unclaimed_evenly(uuid) to authenticated;

revoke all on function public.lookup_room_by_code(text) from public, anon;
revoke all on function public.claim_room_seat(text, uuid, text) from public, anon;
revoke all on function public.claim_qty_slot(uuid, uuid, integer) from public, anon;
revoke all on function public.claim_item_slot(uuid, uuid, integer) from public, anon;
revoke all on function public.upgrade_local_draft_to_live(jsonb) from public, anon;
revoke all on function public.host_release_seat(uuid, uuid) from public, anon;
revoke all on function public.host_reassign_taya(uuid, uuid, boolean) from public, anon;
revoke all on function public.toggle_participant_libre(uuid, uuid, boolean, boolean) from public, anon;
revoke all on function public.host_remove_participant(uuid, uuid, boolean) from public, anon;
revoke all on function public.host_add_participant(uuid, text) from public, anon;
revoke all on function public.host_rename_participant(uuid, uuid, text) from public, anon;
revoke all on function public.host_remove_unclaimed_participant(uuid, uuid) from public, anon;
revoke all on function public.submit_member_payment(uuid, uuid, numeric, text, text, text) from public, anon;
revoke all on function public.log_refund(uuid, uuid, numeric, text, text, text) from public, anon;
revoke all on function public.replace_items_with_equal_split(uuid, numeric, uuid[]) from public, anon;

grant execute on function public.lookup_room_by_code(text) to authenticated;
grant execute on function public.claim_room_seat(text, uuid, text) to authenticated;
grant execute on function public.claim_qty_slot(uuid, uuid, integer) to authenticated;
grant execute on function public.claim_item_slot(uuid, uuid, integer) to authenticated;
grant execute on function public.upgrade_local_draft_to_live(jsonb) to authenticated;
grant execute on function public.host_release_seat(uuid, uuid) to authenticated;
grant execute on function public.host_reassign_taya(uuid, uuid, boolean) to authenticated;
grant execute on function public.toggle_participant_libre(uuid, uuid, boolean, boolean) to authenticated;
grant execute on function public.host_remove_participant(uuid, uuid, boolean) to authenticated;
grant execute on function public.host_add_participant(uuid, text) to authenticated;
grant execute on function public.host_rename_participant(uuid, uuid, text) to authenticated;
grant execute on function public.host_remove_unclaimed_participant(uuid, uuid) to authenticated;
grant execute on function public.submit_member_payment(uuid, uuid, numeric, text, text, text) to authenticated;
grant execute on function public.log_refund(uuid, uuid, numeric, text, text, text) to authenticated;
grant execute on function public.replace_items_with_equal_split(uuid, numeric, uuid[]) to authenticated;

-- ----------------------------------------------------------------------------
-- 7. Realtime Publication & Replica Identity Full
-- ----------------------------------------------------------------------------

alter table public.participants replica identity full;
alter table public.items replica identity full;
alter table public.item_claims replica identity full;
alter table public.room_wallets replica identity full;
alter table public.payments replica identity full;

alter publication supabase_realtime add table
  public.rooms,
  public.participants,
  public.items,
  public.item_claims,
  public.room_wallets,
  public.payments;
