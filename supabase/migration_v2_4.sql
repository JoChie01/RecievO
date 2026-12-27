-- ============================================================================
-- ReceivO v2.4 Live Claim Fix Migration (Incremental from v2.3)
-- Fixes PL/pgSQL SELECT INTO NULL overwrite in public.claim_qty_slot() when a
-- participant claims their first slot on a qty item (0 existing rows -> NULL
-- -> greatest(0, NULL + 1) = 0 -> silently failed to insert).
-- ============================================================================

create or replace function public.claim_qty_slot(
  p_item_id uuid,
  p_participant_id uuid,
  p_delta integer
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

revoke all on function public.claim_qty_slot(uuid, uuid, integer) from public, anon;
grant execute on function public.claim_qty_slot(uuid, uuid, integer) to authenticated;
