-- ============================================================================
-- ReceivO v2.2+ Production Security & Scaling Hardening Migration (Idempotent)
-- Safe to run repeatedly in the Supabase SQL Editor or via Supabase CLI/MCP.
--
-- Includes:
--   1. public.participants column-immutability guard trigger (blocks direct
--      REST mutations of room_id, user_id, and is_libre; forces atomic RPCs).
--   2. Table-level CHECK bounds on qty, price, flat_fee, discount_value
--      (including percent <= 100), slots, and display_time length.
--   3. Storage bucket file_size_limit tightened to 3 MB (3,145,728 bytes)
--      with strict PNG/JPEG/WebP MIME allowlist.
--   4. Composite B-tree indexes for hot ordered queries and pending caps.
--   5. Bounded-batch expired-room cleanup: private.purge_expired_rooms(int)
--      and public.admin_purge_expired_rooms(int) (default 50, max 100).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Column-Immutability Guard on public.participants (Privilege Escalation Fix)
-- ----------------------------------------------------------------------------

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

drop trigger if exists participants_guard_protected_columns on public.participants;
create trigger participants_guard_protected_columns
  before update on public.participants
  for each row
  execute function private.participants_guard_protected_columns();

-- ----------------------------------------------------------------------------
-- 2. Table-Level Input Validation CHECK Constraints (Idempotent)
-- ----------------------------------------------------------------------------

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'rooms_flat_fee_max_chk'
       and conrelid = 'public.rooms'::regclass
  ) then
    alter table public.rooms
      add constraint rooms_flat_fee_max_chk
      check (flat_fee >= 0 and flat_fee <= 1000000);
  end if;

  if not exists (
    select 1 from pg_constraint
     where conname = 'rooms_discount_bounds_chk'
       and conrelid = 'public.rooms'::regclass
  ) then
    alter table public.rooms
      add constraint rooms_discount_bounds_chk
      check (
        discount_value >= 0
        and discount_value <= 1000000
        and (discount_type <> 'percent' or discount_value <= 100)
      );
  end if;

  if not exists (
    select 1 from pg_constraint
     where conname = 'items_qty_max_chk'
       and conrelid = 'public.items'::regclass
  ) then
    alter table public.items
      add constraint items_qty_max_chk
      check (qty >= 1 and qty <= 1000);
  end if;

  if not exists (
    select 1 from pg_constraint
     where conname = 'items_price_max_chk'
       and conrelid = 'public.items'::regclass
  ) then
    alter table public.items
      add constraint items_price_max_chk
      check (price >= 0 and price <= 1000000);
  end if;

  if not exists (
    select 1 from pg_constraint
     where conname = 'item_claims_slots_max_chk'
       and conrelid = 'public.item_claims'::regclass
  ) then
    alter table public.item_claims
      add constraint item_claims_slots_max_chk
      check (slots >= 1 and slots <= 1000);
  end if;

  if not exists (
    select 1 from pg_constraint
     where conname = 'payments_display_time_len_chk'
       and conrelid = 'public.payments'::regclass
  ) then
    alter table public.payments
      add constraint payments_display_time_len_chk
      check (char_length(display_time) <= 16);
  end if;
end;
$$;

-- ----------------------------------------------------------------------------
-- 3. Tighten wallet-qrs Bucket Size Cap to 3 MB & Strict Image MIME Allowlist
-- ----------------------------------------------------------------------------

update storage.buckets
   set public = false,
       file_size_limit = 3145728,
       allowed_mime_types = array['image/jpeg', 'image/png', 'image/webp']
 where id = 'wallet-qrs';

-- ----------------------------------------------------------------------------
-- 4. Composite B-Tree Indexes for Hot Ordered Queries & Cap Checks
-- ----------------------------------------------------------------------------

create index if not exists rooms_host_expires_updated_idx
  on public.rooms (host_uid, expires_at desc, updated_at desc);

create index if not exists participants_room_joined_idx
  on public.participants (room_id, joined_at asc);

create index if not exists items_room_sort_created_idx
  on public.items (room_id, sort_order asc, created_at asc);

create index if not exists room_wallets_room_sort_created_idx
  on public.room_wallets (room_id, sort_order asc, created_at asc);

create index if not exists payments_room_created_idx
  on public.payments (room_id, created_at asc);

create index if not exists payments_room_status_idx
  on public.payments (room_id, status);

create index if not exists payments_room_participant_pending_idx
  on public.payments (room_id, from_participant_id)
  where status = 'pending';

-- ----------------------------------------------------------------------------
-- 5. Bounded-Batch Expired-Room Cleanup (Prevents Edge Function Timeouts)
-- ----------------------------------------------------------------------------

drop function if exists public.admin_purge_expired_rooms();
drop function if exists private.purge_expired_rooms();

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

create or replace function public.admin_purge_expired_rooms(p_batch_limit integer default 50)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select private.purge_expired_rooms(p_batch_limit);
$$;

revoke all on function private.purge_expired_rooms(integer) from public, anon, authenticated;
revoke all on function public.admin_purge_expired_rooms(integer) from public, anon, authenticated;
grant execute on function public.admin_purge_expired_rooms(integer) to service_role;
