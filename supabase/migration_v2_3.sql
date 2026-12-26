-- ============================================================================
-- ReceivO v2.3 Pre-Launch Hardening Migration (Incremental from v2.2)
-- Safe to run on top of an existing v2.2 database.
--
-- Fixes included:
--   1. Expired-room claim lock: private.is_room_claims_locked() now returns
--      true for expired or missing rooms, closing item_claims expiry bypasses.
--   2. Atomic item claim reset trigger on public.items UPDATE when split_mode
--      changes or qty drops below total claimed slots.
--   3. host_reassign_taya(): allows confirming Taya handoff (same
--      taya_participant_id, binding taya_uid) without wiping existing payments.
--   4. host_release_seat() & host_remove_participant(): enforce expires_at > now(),
--      and prevent host_remove_participant() from leaving zero paying members.
--   5. upgrade_local_draft_to_live(): clamps percent discount_value <= 100,
--      ensures at least one paying member, and caps imported qty claim slots.
-- ============================================================================

-- 1. Expired-room claim lock enforcement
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

-- 2. Atomic item claim cleanup trigger when split_mode changes or qty drops below claimed slots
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

drop trigger if exists items_cleanup_invalid_claims_after_update on public.items;
create trigger items_cleanup_invalid_claims_after_update
  after update on public.items
  for each row
  execute function private.items_cleanup_invalid_claims_after_update();

-- 3. host_reassign_taya: allow confirming Taya handoff to the same participant with existing payments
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

-- 4. host_release_seat & host_remove_participant: enforce expiry + min_one_payer invariant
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
  select id, taya_participant_id into v_room
    from public.rooms where id = p_room_id and expires_at > now() for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'room_not_found'); end if;

  select id, user_id into v_part
    from public.participants where id = p_participant_id and room_id = p_room_id for update;
  if not found then return jsonb_build_object('ok', false, 'reason', 'seat_not_found'); end if;
  if v_part.user_id = v_uid then return jsonb_build_object('ok', false, 'reason', 'cannot_release_host_seat'); end if;

  update public.participants set user_id = null where id = v_part.id;
  if v_room.taya_participant_id = v_part.id then
    update public.rooms set taya_uid = null where id = v_room.id;
  end if;
  return jsonb_build_object('ok', true, 'participantId', v_part.id);
end;
$$;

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

-- 5. upgrade_local_draft_to_live: clamp percent discount, enforce >= 1 payer, cap imported qty claims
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
      v_room_id,
      left(coalesce(nullif(trim(v_it->>'name'), ''), 'Item'), 80),
      v_item_qty,
      greatest(0, coalesce((v_it->>'price')::numeric, 0)),
      v_item_mode,
      v_idx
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

-- Re-assert strict execute permissions
revoke all on function public.host_reassign_taya(uuid, uuid, boolean) from public, anon;
revoke all on function public.host_release_seat(uuid, uuid) from public, anon;
revoke all on function public.host_remove_participant(uuid, uuid, boolean) from public, anon;
revoke all on function public.upgrade_local_draft_to_live(jsonb) from public, anon;
grant execute on function public.host_reassign_taya(uuid, uuid, boolean) to authenticated;
grant execute on function public.host_release_seat(uuid, uuid) to authenticated;
grant execute on function public.host_remove_participant(uuid, uuid, boolean) to authenticated;
grant execute on function public.upgrade_local_draft_to_live(jsonb) to authenticated;
