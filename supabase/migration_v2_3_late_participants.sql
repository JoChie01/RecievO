-- ============================================================================
-- ReceivO v2.3 Late Participants & Squad Management Migration (Idempotent)
-- Safe to run repeatedly in the Supabase SQL Editor or via Supabase CLI/MCP.
--
-- Enforces Host-only squad management during active Live Rooms:
--   1. Tightens direct INSERT / UPDATE RLS policies on public.participants
--      to Host-only (guests still join via claim_room_seat RPC; Taya/Host
--      still toggle Libre via toggle_participant_libre RPC).
--   2. Adds atomic Host-only SECURITY DEFINER RPCs:
--      - public.host_add_participant(p_room_id, p_name)
--      - public.host_rename_participant(p_room_id, p_participant_id, p_new_name)
--      - public.host_remove_unclaimed_participant(p_room_id, p_participant_id)
--        (strictly rejects removal if participant is Taya, Host seat, has
--        any claimed item slots, or has pending/verified payments).
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. Tighten Direct RLS Policies on public.participants to Host-Only
-- ----------------------------------------------------------------------------

drop policy if exists "participants_insert_host_or_taya" on public.participants;
drop policy if exists "participants_insert_host" on public.participants;
create policy "participants_insert_host" on public.participants for insert to authenticated
  with check ((select private.is_room_host(room_id)));

drop policy if exists "participants_update_host_or_taya" on public.participants;
drop policy if exists "participants_update_host" on public.participants;
create policy "participants_update_host" on public.participants for update to authenticated
  using ((select private.is_room_host(room_id)))
  with check ((select private.is_room_host(room_id)));

-- ----------------------------------------------------------------------------
-- 2. Host-Only Add Latecomer RPC (Triggers Realtime INSERT on participants)
-- ----------------------------------------------------------------------------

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

  perform 1
    from public.rooms
   where id = p_room_id
     and expires_at > now()
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'room_not_found');
  end if;

  if char_length(v_trimmed) < 1 or char_length(v_trimmed) > 40 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_name');
  end if;

  select count(*) into v_member_count
    from public.participants
   where room_id = p_room_id;
  if v_member_count >= 40 then
    return jsonb_build_object('ok', false, 'reason', 'room_full');
  end if;

  if exists (
    select 1
      from public.participants
     where room_id = p_room_id
       and lower(trim(name)) = lower(v_trimmed)
  ) then
    return jsonb_build_object('ok', false, 'reason', 'duplicate_name');
  end if;

  insert into public.participants (room_id, user_id, name, is_libre)
  values (p_room_id, null, v_trimmed, false)
  returning id into v_new_id;

  return jsonb_build_object(
    'ok', true,
    'participant', jsonb_build_object(
      'id', v_new_id,
      'name', v_trimmed,
      'isLibre', false,
      'userId', null
    )
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 3. Host-Only Rename Participant RPC (Preserves ID, Claims & Payments)
-- ----------------------------------------------------------------------------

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

  perform 1
    from public.rooms
   where id = p_room_id
     and expires_at > now()
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'room_not_found');
  end if;

  if char_length(v_trimmed) < 1 or char_length(v_trimmed) > 40 then
    return jsonb_build_object('ok', false, 'reason', 'invalid_name');
  end if;

  select id, name into v_part
    from public.participants
   where id = p_participant_id
     and room_id = p_room_id
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'participant_not_found');
  end if;

  if exists (
    select 1
      from public.participants
     where room_id = p_room_id
       and id <> p_participant_id
       and lower(trim(name)) = lower(v_trimmed)
  ) then
    return jsonb_build_object('ok', false, 'reason', 'duplicate_name');
  end if;

  update public.participants
     set name = v_trimmed
   where id = p_participant_id
     and room_id = p_room_id;

  return jsonb_build_object(
    'ok', true,
    'participantId', p_participant_id,
    'name', v_trimmed
  );
end;
$$;

-- ----------------------------------------------------------------------------
-- 4. Guarded Host-Only Remove Unclaimed/Unpaid Latecomer RPC
--    Rejects removal if Taya, Host seat, has claimed slots, or has payments.
-- ----------------------------------------------------------------------------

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
    from public.rooms
   where id = p_room_id
     and expires_at > now()
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'room_not_found');
  end if;

  select id, user_id, is_libre into v_part
    from public.participants
   where id = p_participant_id
     and room_id = p_room_id
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'participant_not_found');
  end if;

  if v_part.user_id = v_uid then
    return jsonb_build_object('ok', false, 'reason', 'cannot_remove_host_seat');
  end if;

  if v_room.taya_participant_id = v_part.id then
    return jsonb_build_object('ok', false, 'reason', 'is_taya');
  end if;

  if exists (
    select 1
      from public.item_claims
     where room_id = p_room_id
       and participant_id = v_part.id
       and slots > 0
  ) then
    return jsonb_build_object('ok', false, 'reason', 'has_claims');
  end if;

  if exists (
    select 1
      from public.payments
     where room_id = p_room_id
       and from_participant_id = v_part.id
       and status in ('pending', 'verified')
  ) then
    return jsonb_build_object('ok', false, 'reason', 'has_payments');
  end if;

  if not v_part.is_libre then
    select count(*) into v_other_payers
      from public.participants
     where room_id = p_room_id
       and is_libre = false
       and id <> v_part.id;
    if v_other_payers < 1 then
      return jsonb_build_object('ok', false, 'reason', 'min_one_payer');
    end if;
  end if;

  delete from public.participants
   where id = v_part.id
     and room_id = p_room_id;

  return jsonb_build_object('ok', true, 'participantId', v_part.id);
end;
$$;

-- ----------------------------------------------------------------------------
-- 5. Strict Execute Privileges (Authenticated Only; Host Enforced Inside RPC)
-- ----------------------------------------------------------------------------

revoke all on function public.host_add_participant(uuid, text) from public, anon;
revoke all on function public.host_rename_participant(uuid, uuid, text) from public, anon;
revoke all on function public.host_remove_unclaimed_participant(uuid, uuid) from public, anon;

grant execute on function public.host_add_participant(uuid, text) to authenticated;
grant execute on function public.host_rename_participant(uuid, uuid, text) to authenticated;
grant execute on function public.host_remove_unclaimed_participant(uuid, uuid) to authenticated;
