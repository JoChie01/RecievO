  -- ============================================================================
  -- ReceivO v2.0 -> v2.1 Idempotent Security & Integrity Hardening Migration
  -- Safe to run on an existing live Supabase project (preserves all existing data)
  -- ============================================================================

  begin;

  -- 1. Add payments.kind ('payment' | 'refund') and amount upper bound
  alter table public.payments
    add column if not exists kind text not null default 'payment';

  do $$
  begin
    if not exists (
      select 1 from pg_constraint where conname = 'payments_kind_chk'
    ) then
      alter table public.payments
        add constraint payments_kind_chk check (kind in ('payment', 'refund'));
    end if;

    if not exists (
      select 1 from pg_constraint where conname = 'payments_amount_max_chk'
    ) then
      alter table public.payments
        add constraint payments_amount_max_chk check (amount > 0 and amount <= 1000000);
    end if;

    if not exists (
      select 1 from pg_constraint where conname = 'payments_refund_status_chk'
    ) then
      alter table public.payments
        add constraint payments_refund_status_chk check (kind <> 'refund' or status in ('verified', 'voided'));
    end if;
  end $$;

  -- 2. Sanitize any cross-scope QR paths & enforce strict bucket folder ownership
  update public.room_wallets
    set qr_storage_path = null
  where qr_storage_path is not null
    and qr_storage_path not like ('rooms/' || room_id::text || '/%');

  update public.saved_wallets
    set qr_storage_path = null
  where qr_storage_path is not null
    and qr_storage_path not like ('users/' || user_id::text || '/%');

  do $$
  begin
    if not exists (
      select 1 from pg_constraint where conname = 'room_wallets_qr_path_scope_chk'
    ) then
      alter table public.room_wallets
        add constraint room_wallets_qr_path_scope_chk
        check (qr_storage_path is null or qr_storage_path like ('rooms/' || room_id::text || '/%'));
    end if;

    if not exists (
      select 1 from pg_constraint where conname = 'saved_wallets_qr_path_scope_chk'
    ) then
      alter table public.saved_wallets
        add constraint saved_wallets_qr_path_scope_chk
        check (qr_storage_path is null or qr_storage_path like ('users/' || user_id::text || '/%'));
    end if;
  end $$;

  -- 3. Clean dangling selected_wallet_id references and add indexed FK
  update public.rooms r
    set selected_wallet_id = null
  where selected_wallet_id is not null
    and not exists (select 1 from public.room_wallets rw where rw.id = r.selected_wallet_id);

  do $$
  begin
    if not exists (
      select 1 from pg_constraint where conname = 'rooms_selected_wallet_fk'
    ) then
      alter table public.rooms
        add constraint rooms_selected_wallet_fk
        foreign key (selected_wallet_id)
        references public.room_wallets(id)
        on delete set null
        deferrable initially deferred;
    end if;
  end $$;

  create index if not exists rooms_selected_wallet_id_idx
    on public.rooms (selected_wallet_id) where selected_wallet_id is not null;

  -- 4. Clean any ghost taya_uid where taya_participant_id is already null
  update public.rooms
    set taya_uid = null
  where taya_participant_id is null
    and taya_uid is not null;

  -- 5. Guard & Cleanup Triggers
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

  drop trigger if exists participants_cleanup_taya_before_delete on public.participants;
  create trigger participants_cleanup_taya_before_delete
    before delete on public.participants
    for each row execute function private.participants_cleanup_taya_before_delete();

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

  drop trigger if exists rooms_guard_protected_columns on public.rooms;
  create trigger rooms_guard_protected_columns
    before update on public.rooms
    for each row execute function private.rooms_guard_protected_columns();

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

  drop trigger if exists payments_guard_immutable_fields on public.payments;
  create trigger payments_guard_immutable_fields
    before update on public.payments
    for each row execute function private.payments_guard_immutable_fields();

  -- 6. Enforce expires_at in helpers & RLS policies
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

  create or replace function private.purge_expired_rooms()
  returns jsonb
  language plpgsql
  security definer
  set search_path = ''
  as $$
  declare
    v_paths text[];
    v_deleted integer := 0;
  begin
    select coalesce(array_agg(rw.qr_storage_path), array[]::text[])
      into v_paths
      from public.room_wallets rw
      join public.rooms r on r.id = rw.room_id
    where r.expires_at <= now()
      and rw.qr_storage_path is not null
      and rw.qr_storage_path like ('rooms/' || rw.room_id::text || '/%');

    delete from public.rooms where expires_at <= now();
    get diagnostics v_deleted = row_count;

    return jsonb_build_object(
      'deletedRooms', v_deleted,
      'storagePathsToRemove', to_jsonb(coalesce(v_paths, array[]::text[]))
    );
  end;
  $$;
  revoke all on function private.purge_expired_rooms() from public, anon, authenticated;

  drop policy if exists "rooms_select_member" on public.rooms;
  create policy "rooms_select_member" on public.rooms for select to authenticated
    using (
      expires_at > now()
      and (
        host_uid = (select auth.uid())
        or taya_uid = (select auth.uid())
        or (select private.is_room_member(id))
      )
    );

  drop policy if exists "rooms_update_host_or_taya" on public.rooms;
  create policy "rooms_update_host_or_taya" on public.rooms for update to authenticated
    using (expires_at > now() and (host_uid = (select auth.uid()) or taya_uid = (select auth.uid())))
    with check (
      host_uid = (select auth.uid())
      or (taya_uid = (select auth.uid()) and host_uid = (select private.room_host_uid(id)))
    );

  drop policy if exists "participants_insert_host_or_taya" on public.participants;
  create policy "participants_insert_host_or_taya" on public.participants for insert to authenticated
    with check ((select private.is_room_taya_or_host(room_id)));

  drop policy if exists "participants_update_host_or_taya" on public.participants;
  create policy "participants_update_host_or_taya" on public.participants for update to authenticated
    using ((select private.is_room_taya_or_host(room_id)))
    with check ((select private.is_room_taya_or_host(room_id)));

  drop policy if exists "payments_delete_host_or_taya" on public.payments;
  create policy "payments_delete_host_or_taya" on public.payments for delete to authenticated
    using ((select private.is_room_taya_or_host(room_id)));

  drop policy if exists "payments_insert_member_or_taya" on public.payments;
  create policy "payments_insert_member_or_taya" on public.payments for insert to authenticated
    with check (
      (select private.is_room_taya_or_host(room_id))
      and (
        (kind = 'payment' and status in ('pending', 'verified'))
        or (kind = 'refund' and status = 'verified' and reviewed_by_user_id = (select auth.uid()))
      )
    );

  -- 7. Upgrade & Add Atomic SECURITY DEFINER RPCs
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
    v_pay_kind text;
    v_pay_status text;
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

    insert into public.rooms (room_code, host_uid, title, current_step, tax_percent, service_charge_percent, flat_fee, discount_type, discount_value)
    values (
      v_room_code, v_uid, v_title, v_step,
      least(100, greatest(0, coalesce((p_payload->>'taxPercent')::numeric, 0))),
      least(100, greatest(0, coalesce((p_payload->>'serviceChargePercent')::numeric, 0))),
      greatest(0, coalesce((p_payload->>'flatFee')::numeric, 0)),
      v_discount_type,
      greatest(0, coalesce((p_payload->>'discountValue')::numeric, 0))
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

    v_idx := 0;
    for v_it in select * from jsonb_array_elements(coalesce(p_payload->'items', '[]'::jsonb)) loop
      v_idx := v_idx + 1;
      insert into public.items (room_id, name, qty, price, split_mode, sort_order)
      values (
        v_room_id, left(coalesce(nullif(trim(v_it->>'name'), ''), 'Item'), 80),
        case when (v_it->>'splitMode') = 'shared' then 1 else greatest(1, coalesce((v_it->>'qty')::integer, 1)) end,
        greatest(0, coalesce((v_it->>'price')::numeric, 0)),
        case when (v_it->>'splitMode') = 'shared' then 'shared' else 'qty' end, v_idx
      ) returning id into v_new_iid;
      for v_cl in select * from jsonb_array_elements(coalesce(v_it->'claims', '[]'::jsonb)) loop
        if (v_p_map ? (v_cl->>'participantId')) and coalesce((v_cl->>'slots')::integer, 0) > 0 then
          insert into public.item_claims (room_id, item_id, participant_id, slots, claimed_by_user_id)
          values (v_room_id, v_new_iid, (v_p_map->>(v_cl->>'participantId'))::uuid, greatest(1, (v_cl->>'slots')::integer), v_uid)
          on conflict (item_id, participant_id) do nothing;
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
    select id, taya_participant_id into v_room from public.rooms where id = p_room_id for update;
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
    v_part record;
    v_payment_count integer;
  begin
    if v_uid is null then return jsonb_build_object('ok', false, 'reason', 'unauthenticated'); end if;
    if not private.is_room_taya_or_host(p_room_id) then return jsonb_build_object('ok', false, 'reason', 'forbidden'); end if;

    perform 1 from public.rooms where id = p_room_id and expires_at > now() for update;
    if not found then return jsonb_build_object('ok', false, 'reason', 'room_not_found'); end if;

    select id, user_id, is_libre into v_part
      from public.participants
    where id = p_new_taya_participant_id and room_id = p_room_id for update;
    if not found then return jsonb_build_object('ok', false, 'reason', 'participant_not_found'); end if;
    if v_part.is_libre then return jsonb_build_object('ok', false, 'reason', 'libre_cannot_be_taya'); end if;

    select count(*) into v_payment_count
      from public.payments
    where room_id = p_room_id and status in ('pending', 'verified');
    if v_payment_count > 0 and not p_clear_payments then
      return jsonb_build_object('ok', false, 'reason', 'payments_exist', 'paymentCount', v_payment_count);
    end if;

    if p_clear_payments then
      delete from public.payments where room_id = p_room_id;
    end if;

    update public.rooms
      set taya_participant_id = v_part.id,
          taya_uid = v_part.user_id
    where id = p_room_id;

    return jsonb_build_object('ok', true, 'tayaParticipantId', v_part.id, 'tayaUid', v_part.user_id);
  end;
  $$;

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
    v_payment_count integer;
  begin
    if v_uid is null or not private.is_room_host(p_room_id) then
      return jsonb_build_object('ok', false, 'reason', 'forbidden');
    end if;

    select id, taya_participant_id into v_room
      from public.rooms where id = p_room_id for update;
    if not found then return jsonb_build_object('ok', false, 'reason', 'room_not_found'); end if;

    select id, user_id into v_part
      from public.participants where id = p_participant_id and room_id = p_room_id for update;
    if not found then return jsonb_build_object('ok', false, 'reason', 'participant_not_found'); end if;
    if v_part.user_id = v_uid then
      return jsonb_build_object('ok', false, 'reason', 'cannot_remove_host_seat');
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

  create or replace function public.admin_purge_expired_rooms()
  returns jsonb
  language sql
  security definer
  set search_path = ''
  as $$
    select private.purge_expired_rooms();
  $$;

  revoke all on function public.admin_purge_expired_rooms() from public, anon, authenticated;
  grant execute on function public.admin_purge_expired_rooms() to service_role;

  revoke all on function public.toggle_participant_libre(uuid, uuid, boolean, boolean) from public, anon;
  revoke all on function public.host_remove_participant(uuid, uuid, boolean) from public, anon;
  revoke all on function public.submit_member_payment(uuid, uuid, numeric, text, text, text) from public, anon;
  revoke all on function public.log_refund(uuid, uuid, numeric, text, text, text) from public, anon;
  revoke all on function public.replace_items_with_equal_split(uuid, numeric, uuid[]) from public, anon;

  grant execute on function public.toggle_participant_libre(uuid, uuid, boolean, boolean) to authenticated;
  grant execute on function public.host_remove_participant(uuid, uuid, boolean) to authenticated;
  grant execute on function public.submit_member_payment(uuid, uuid, numeric, text, text, text) to authenticated;
  grant execute on function public.log_refund(uuid, uuid, numeric, text, text, text) to authenticated;
  grant execute on function public.replace_items_with_equal_split(uuid, numeric, uuid[]) to authenticated;

  commit;
