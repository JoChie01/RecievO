-- ============================================================================
-- ReceivO v2.1 -> v2.2 Real-World Readiness Hardening Migration
-- Safe & idempotent on an existing live Supabase project
-- ============================================================================

begin;

-- 1. Abuse-prevention cap triggers
create or replace function private.enforce_room_host_cap()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_active_count integer;
begin
  select count(*) into v_active_count
    from public.rooms
   where host_uid = new.host_uid
     and expires_at > now();
  if v_active_count >= 25 then
    raise exception 'Maximum of 25 active live rooms per host reached' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists rooms_enforce_host_cap on public.rooms;
create trigger rooms_enforce_host_cap
  before insert on public.rooms
  for each row execute function private.enforce_room_host_cap();

create or replace function private.enforce_participants_cap()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  select count(*) into v_count from public.participants where room_id = new.room_id;
  if v_count >= 40 then
    raise exception 'Room is full (maximum 40 participants)' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists participants_enforce_cap on public.participants;
create trigger participants_enforce_cap
  before insert on public.participants
  for each row execute function private.enforce_participants_cap();

create or replace function private.enforce_items_cap()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  select count(*) into v_count from public.items where room_id = new.room_id;
  if v_count >= 150 then
    raise exception 'Maximum of 150 items per receipt reached' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists items_enforce_cap on public.items;
create trigger items_enforce_cap
  before insert on public.items
  for each row execute function private.enforce_items_cap();

create or replace function private.enforce_room_wallets_cap()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  select count(*) into v_count from public.room_wallets where room_id = new.room_id;
  if v_count >= 10 then
    raise exception 'Maximum of 10 payment channels per room reached' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists room_wallets_enforce_cap on public.room_wallets;
create trigger room_wallets_enforce_cap
  before insert on public.room_wallets
  for each row execute function private.enforce_room_wallets_cap();

create or replace function private.enforce_saved_wallets_cap()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  select count(*) into v_count from public.saved_wallets where user_id = new.user_id;
  if v_count >= 15 then
    raise exception 'Maximum of 15 saved personal wallets reached' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

drop trigger if exists saved_wallets_enforce_cap on public.saved_wallets;
create trigger saved_wallets_enforce_cap
  before insert on public.saved_wallets
  for each row execute function private.enforce_saved_wallets_cap();

-- 2. Prevent anonymous Taya seat takeover + graceful 40-member cap in claim_room_seat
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

-- 3. Atomic bulk claim RPCs
create or replace function public.toggle_all_shared_claims(
  p_room_id uuid,
  p_participant_id uuid,
  p_join boolean
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_part record;
  v_can_manage boolean;
  v_locked boolean;
  v_affected integer := 0;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;

  select id, room_id, user_id into v_part
    from public.participants
   where id = p_participant_id and room_id = p_room_id;
  if not found then return jsonb_build_object('ok', false, 'reason', 'participant_not_found'); end if;

  v_can_manage := private.is_room_taya_or_host(p_room_id);
  v_locked := private.is_room_claims_locked(p_room_id);

  if v_part.user_id is distinct from v_uid and not v_can_manage then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;
  if v_locked and not v_can_manage then
    return jsonb_build_object('ok', false, 'reason', 'claims_locked');
  end if;

  if p_join then
    insert into public.item_claims (room_id, item_id, participant_id, slots, claimed_by_user_id)
    select p_room_id, i.id, v_part.id, 1, v_uid
      from public.items i
     where i.room_id = p_room_id and i.split_mode = 'shared'
    on conflict (item_id, participant_id)
    do update set slots = 1, claimed_by_user_id = v_uid, updated_at = now();
    get diagnostics v_affected = row_count;
  else
    delete from public.item_claims ic
     using public.items i
     where ic.item_id = i.id
       and ic.room_id = p_room_id
       and ic.participant_id = v_part.id
       and i.split_mode = 'shared';
    get diagnostics v_affected = row_count;
  end if;

  return jsonb_build_object('ok', true, 'affected', v_affected);
end;
$$;

create or replace function public.split_unclaimed_evenly(p_room_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_payers uuid[];
  v_payer_count integer;
  v_cursor integer := 0;
  v_updated_lines integer := 0;
  v_it record;
  v_claimed integer;
  v_rem integer;
  v_target_pid uuid;
begin
  if v_uid is null or not private.is_room_taya_or_host(p_room_id) then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;

  perform 1 from public.rooms where id = p_room_id and expires_at > now() for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'room_not_found'); end if;

  select array_agg(id order by joined_at asc, id asc) into v_payers
    from public.participants
   where room_id = p_room_id and is_libre = false;

  v_payer_count := coalesce(array_length(v_payers, 1), 0);
  if v_payer_count = 0 then
    return jsonb_build_object('ok', false, 'reason', 'no_payers');
  end if;

  for v_it in
    select id, qty, split_mode
      from public.items
     where room_id = p_room_id
     order by sort_order asc, created_at asc
  loop
    perform pg_advisory_xact_lock(hashtextextended(v_it.id::text, 0));

    if v_it.split_mode = 'shared' then
      if not exists (select 1 from public.item_claims where item_id = v_it.id) then
        insert into public.item_claims (room_id, item_id, participant_id, slots, claimed_by_user_id)
        select p_room_id, v_it.id, pid, 1, v_uid
          from unnest(v_payers) as pid
        on conflict (item_id, participant_id) do nothing;
        v_updated_lines := v_updated_lines + 1;
      end if;
    else
      select coalesce(sum(slots), 0) into v_claimed
        from public.item_claims where item_id = v_it.id;
      v_rem := greatest(0, v_it.qty - v_claimed);
      if v_rem > 0 then
        v_updated_lines := v_updated_lines + 1;
        while v_rem > 0 loop
          v_target_pid := v_payers[(v_cursor % v_payer_count) + 1];
          insert into public.item_claims (room_id, item_id, participant_id, slots, claimed_by_user_id)
          values (p_room_id, v_it.id, v_target_pid, 1, v_uid)
          on conflict (item_id, participant_id)
          do update set slots = public.item_claims.slots + 1, claimed_by_user_id = v_uid, updated_at = now();
          v_cursor := v_cursor + 1;
          v_rem := v_rem - 1;
        end loop;
      end if;
    end if;
  end loop;

  return jsonb_build_object('ok', true, 'updatedLines', v_updated_lines, 'payerCount', v_payer_count);
end;
$$;

revoke all on function public.toggle_all_shared_claims(uuid, uuid, boolean) from public, anon;
revoke all on function public.split_unclaimed_evenly(uuid) from public, anon;
grant execute on function public.toggle_all_shared_claims(uuid, uuid, boolean) to authenticated;
grant execute on function public.split_unclaimed_evenly(uuid) to authenticated;

-- 4. Enhanced purge_expired_rooms + stale anonymous user listing helper
create or replace function private.purge_expired_rooms()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room_ids uuid[];
  v_paths text[];
  v_deleted integer := 0;
begin
  select coalesce(array_agg(id), array[]::uuid[])
    into v_room_ids
    from public.rooms
   where expires_at <= now();

  select coalesce(array_agg(rw.qr_storage_path), array[]::text[])
    into v_paths
    from public.room_wallets rw
   where rw.room_id = any(v_room_ids)
     and rw.qr_storage_path is not null
     and rw.qr_storage_path like ('rooms/' || rw.room_id::text || '/%');

  delete from public.rooms where id = any(v_room_ids);
  get diagnostics v_deleted = row_count;

  return jsonb_build_object(
    'deletedRooms', v_deleted,
    'expiredRoomIds', to_jsonb(coalesce(v_room_ids, array[]::uuid[])),
    'storagePathsToRemove', to_jsonb(coalesce(v_paths, array[]::text[]))
  );
end;
$$;

create or replace function public.admin_list_stale_anon_users(p_limit integer default 100)
returns uuid[]
language sql
security definer
set search_path = ''
as $$
  select coalesce(array_agg(u.id), array[]::uuid[])
    from (
      select au.id
        from auth.users au
       where au.is_anonymous is true
         and au.created_at < (now() - interval '30 days')
         and not exists (select 1 from public.participants p where p.user_id = au.id)
         and not exists (select 1 from public.rooms r where r.host_uid = au.id)
       order by au.created_at asc
       limit greatest(1, least(500, coalesce(p_limit, 100)))
    ) u;
$$;

revoke all on function public.admin_list_stale_anon_users(integer) from public, anon, authenticated;
grant execute on function public.admin_list_stale_anon_users(integer) to service_role;

commit;
