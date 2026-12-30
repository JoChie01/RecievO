-- ============================================================================
-- ReceivO v2.4 Realistic Price, Qty & Charge Limits Migration (Idempotent)
-- Safe to run repeatedly in the Supabase SQL Editor or via Supabase CLI/MCP.
--
-- Ensures server-side CHECK constraints match client-side validation limits
-- (MAX_ITEM_PRICE = ₱1,000,000.00, qty 1..1,000, flat_fee 0..1,000,000,
-- discount_value 0..1,000,000 with percent <= 100).
-- Aligned with supabase/schema.sql and migration_v2_2_hardening.sql.
-- ============================================================================

do $$
begin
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
     where conname = 'items_qty_max_chk'
       and conrelid = 'public.items'::regclass
  ) then
    alter table public.items
      add constraint items_qty_max_chk
      check (qty >= 1 and qty <= 1000);
  end if;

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
end;
$$;
