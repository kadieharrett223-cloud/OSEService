-- Actual warehouse unloading is separate from legacy port arrival and planning ETA.
-- Do not infer or backfill physical arrival from any historical estimate/port date.
alter table public.containers add column if not exists warehouse_arrival_date date;
comment on column public.containers.warehouse_arrival_date is
  'Confirmed date the container truck was unloaded at the warehouse. Independent of port ETA and legacy port_date; does not post receipts or stock.';
