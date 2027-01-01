-- ============================================================================
-- ReceivO v2.5 Live Room Zero-Share Settlement Confirmation (Idempotent)
-- Safe to run repeatedly in the Supabase SQL Editor or via Supabase CLI/MCP.
--
-- Stores the Host/Taya's confirmation signature on public.rooms so every
-- connected device (Host, Taya, and Guests) receives it via Realtime and
-- preserves it across reloads.
--
-- Database-enforced guarantees:
-- 1. Only the room Host or Taya may set/update zero_share_confirmed_sig
--    (enforced by rooms_update_host_or_taya RLS + BEFORE UPDATE guard trigger).
-- 2. Any claim, item, participant/Libre, or Taya change automatically clears
--    zero_share_confirmed_sig to NULL so the app asks again.
-- ============================================================================

alter table public.rooms
  add column if not exists zero_share_confirmed_sig text null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'rooms_zero_share_confirmed_sig_len_chk'
       and conrelid = 'public.rooms'::regclass
  ) then
    alter table public.rooms
      add constraint rooms_zero_share_confirmed_sig_len_chk
      check (
        zero_share_confirmed_sig is null
        or char_length(zero_share_confirmed_sig) <= 8192
      );
  end if;
end;
$$;

-- Guard zero_share_confirmed_sig updates (Host/Taya only) & auto-clear on Taya change
create or replace function private.rooms_guard_zero_share_confirm()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if new.taya_participant_id is distinct from old.taya_participant_id
     or new.taya_uid is distinct from old.taya_uid then
    new.zero_share_confirmed_sig := null;
  end if;

  if current_user = 'authenticated'
     and new.zero_share_confirmed_sig is distinct from old.zero_share_confirmed_sig then
    if not (
      old.host_uid = (select auth.uid())
      or old.taya_uid = (select auth.uid())
    ) then
      raise exception 'Only the Host or Taya may confirm zero-share settlement'
        using errcode = '42501';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists rooms_guard_zero_share_confirm on public.rooms;
create trigger rooms_guard_zero_share_confirm
  before update on public.rooms
  for each row execute function private.rooms_guard_zero_share_confirm();

-- Auto-clear zero_share_confirmed_sig whenever claims, items, or squad Libre/membership change
create or replace function private.clear_room_zero_share_confirm()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_room_id uuid := coalesce(new.room_id, old.room_id);
begin
  if v_room_id is not null then
    update public.rooms
       set zero_share_confirmed_sig = null
     where id = v_room_id
       and zero_share_confirmed_sig is not null;
  end if;
  return null;
end;
$$;

revoke all on function private.rooms_guard_zero_share_confirm() from public, anon;
grant execute on function private.rooms_guard_zero_share_confirm() to authenticated;
revoke all on function private.clear_room_zero_share_confirm() from public, anon, authenticated;

drop trigger if exists item_claims_clear_zero_share_confirm on public.item_claims;
create trigger item_claims_clear_zero_share_confirm
  after insert or update or delete on public.item_claims
  for each row execute function private.clear_room_zero_share_confirm();

drop trigger if exists items_clear_zero_share_confirm on public.items;
create trigger items_clear_zero_share_confirm
  after insert or update of qty, price, split_mode or delete on public.items
  for each row execute function private.clear_room_zero_share_confirm();

drop trigger if exists participants_clear_zero_share_confirm on public.participants;
create trigger participants_clear_zero_share_confirm
  after insert or update of is_libre or delete on public.participants
  for each row execute function private.clear_room_zero_share_confirm();
