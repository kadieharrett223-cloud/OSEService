-- Deliberate item cancellations are separate from historical mapping removals.
-- No existing business rows are changed by this migration.
alter table public.shipping_order_lines
  add column line_cancelled_at timestamptz,
  add column line_cancellation_reason text,
  add column line_cancellation_event_id uuid,
  add column line_cancellation_memo_status text
    check (line_cancellation_memo_status in ('PENDING', 'SYNCED', 'FAILED', 'NOT_LINKED')),
  add column line_cancellation_memo_error text;

create index shipping_order_lines_cancellation_event
  on public.shipping_order_lines(line_cancellation_event_id)
  where line_cancellation_event_id is not null;

create function public.cancel_shipping_order_line(
  p_order_id uuid, p_line_id uuid, p_reason text,
  p_expected_remaining numeric, p_actor_id uuid
) returns jsonb
language plpgsql security invoker set search_path = public
as $$
declare
  v_order public.shipping_orders%rowtype;
  v_target public.shipping_order_lines%rowtype;
  v_qbo_line_id uuid;
  v_candidates uuid[];
  v_order_ids uuid[];
  v_line_ids uuid[];
  v_product_ids uuid[];
  v_before jsonb;
  v_details jsonb;
  v_event uuid := gen_random_uuid();
  v_remaining numeric;
  v_max_fulfilled numeric;
  v_sku text;
  v_released numeric;
begin
  if p_actor_id is null or not exists(select 1 from public.access_users where id = p_actor_id) then
    raise exception 'A signed-in employee is required';
  end if;
  select * into strict v_order from public.shipping_orders where id = p_order_id;
  select array_agg(id order by id) into v_order_ids from public.shipping_orders
    where id = p_order_id or (v_order.source_invoice_id is not null and source_invoice_id = v_order.source_invoice_id);
  perform 1 from public.shipping_orders where id = any(v_order_ids) order by id for update;
  select * into strict v_target from public.shipping_order_lines
    where id = p_line_id and shipping_order_id = p_order_id for update;
  if v_target.line_cancellation_event_id is not null then
    select details into strict v_details from public.audit_log where id = v_target.line_cancellation_event_id;
    return v_details || jsonb_build_object('status', 'already_cancelled');
  end if;
  if upper(coalesce(v_order.cancellation_status, '')) = 'CANCELLED' then raise exception 'Order is already cancelled'; end if;
  if length(trim(coalesce(p_reason, ''))) < 3 or length(p_reason) > 1000 then raise exception 'Enter a reason between 3 and 1000 characters'; end if;
  if upper(v_target.fulfillment_status) in ('CANCELLED','REMOVED','DENIED','FULFILLED') then raise exception 'This line is already closed'; end if;
  v_remaining := greatest(v_target.ordered_qty, v_target.approved_qty) - v_target.fulfilled_qty;
  if v_remaining <= 0 or p_expected_remaining is distinct from v_remaining then raise exception 'The remaining quantity changed. Refresh the order before cancelling'; end if;
  v_qbo_line_id := v_target.qbo_invoice_line_id;
  -- A legacy row can be linked only when one exact, live product/quantity obligation exists.
  -- Never use invoice number or a fuzzy SKU to cancel another obligation.
  if v_qbo_line_id is null and v_order.source_invoice_id is not null then
    select array_agg(l.id) into v_candidates
    from public.qbo_invoice_lines l join public.qbo_invoices i on i.id = l.qbo_invoice_id
    where l.qbo_invoice_id = v_order.source_invoice_id and l.product_id = v_target.product_id
      and l.ordered_qty = greatest(v_target.ordered_qty, v_target.approved_qty)
      and exists(select 1 from jsonb_array_elements(coalesce(i.raw_payload->'Line','[]'::jsonb)) r where r->>'Id' = l.qbo_line_id);
    if coalesce(cardinality(v_candidates), 0) <> 1 then
      raise exception 'This historical item needs an exact invoice-line mapping before cancellation';
    end if;
    v_qbo_line_id := v_candidates[1];
  end if;
  if v_qbo_line_id is not null and not exists(select 1 from public.qbo_invoice_lines
    where id = v_qbo_line_id and qbo_invoice_id = v_order.source_invoice_id) then
    raise exception 'Invoice-line identity does not match this order';
  end if;
  select array_agg(l.id order by l.id) into v_line_ids from public.shipping_order_lines l
    where l.shipping_order_id = any(v_order_ids) and (l.id = p_line_id
      or (v_qbo_line_id is not null and l.qbo_invoice_line_id = v_qbo_line_id)
      or (v_target.source_record_id is not null and l.source_record_id = v_target.source_record_id));
  perform 1 from public.shipping_order_lines where id = any(v_line_ids) order by id for update;
  select max(fulfilled_qty), array_agg(distinct product_id), jsonb_agg(to_jsonb(l) order by id)
    into v_max_fulfilled, v_product_ids, v_before from public.shipping_order_lines l where id = any(v_line_ids);
  if v_max_fulfilled <> v_target.fulfilled_qty or exists(select 1 from public.shipping_order_lines
      where id = any(v_line_ids) and ((qbo_invoice_line_id is not null and qbo_invoice_line_id is distinct from v_qbo_line_id) or product_id <> v_target.product_id
        or greatest(ordered_qty, approved_qty) <> greatest(v_target.ordered_qty, v_target.approved_qty)
        or line_cancelled_at is not null)) then
    raise exception 'Duplicate representations have conflicting quantities or history; review before cancellation';
  end if;
  select sku into v_sku from public.products where id = v_target.product_id;
  select coalesce(sum(quantity),0) into v_released from public.inventory_allocations
    where shipping_order_line_id = any(v_line_ids) and allocation_status <> 'RELEASED';
  update public.inventory_allocations set allocation_status = 'RELEASED'
    where shipping_order_line_id = any(v_line_ids) and allocation_status <> 'RELEASED';
  update public.shipping_order_lines
    set cancelled_qty = greatest(ordered_qty, approved_qty) - fulfilled_qty,
        qbo_invoice_line_id = case when exists(select 1 from public.shipping_order_lines sibling
          where sibling.shipping_order_id = shipping_order_lines.shipping_order_id
            and sibling.id <> shipping_order_lines.id and sibling.qbo_invoice_line_id = v_qbo_line_id
            and sibling.product_id = shipping_order_lines.product_id)
          then qbo_invoice_line_id else coalesce(qbo_invoice_line_id, v_qbo_line_id) end,
        line_cancelled_at = now(), line_cancellation_reason = trim(p_reason),
        line_cancellation_event_id = v_event, line_cancellation_memo_status = 'PENDING',
        approval_status = 'REMOVED', fulfillment_status = 'CANCELLED', allocation_status = 'RELEASED',
        queue_position_start = null, queue_position_count = null,
        suggested_assignment_source = null, suggested_container_id = null
    where id = any(v_line_ids);
  if v_qbo_line_id is not null or v_target.source_record_id is not null then
    insert into public.reviewed_obligation_resolutions(source_record_id,qbo_invoice_line_id,resolution_type,resolution_note,reviewed_by)
      values(v_target.source_record_id,v_qbo_line_id::text,'CANCELLED_CLOSED',trim(p_reason),p_actor_id);
  end if;
  v_details := jsonb_build_object('event_id',v_event,'order_id',p_order_id,'order_ids',v_order_ids,
    'line_id',p_line_id,'line_ids',v_line_ids,'product_ids',v_product_ids,'qbo_invoice_line_id',v_qbo_line_id,
    'sku',v_sku,'cancelled_qty',v_remaining,'fulfilled_qty_preserved',v_target.fulfilled_qty,
    'reason',trim(p_reason),'occurred_at',now(),'reservation_qty_released',v_released,'before',v_before,
    'physical_stock_changed',false,'shipment_history_changed',false,'invoice_amounts_changed',false,
    'memo_message',format('Item cancelled in OCC: %s; remaining quantity %s cancelled; %s already fulfilled unchanged. Reason: %s. Invoice amounts, payments and credits unchanged.',v_sku,v_remaining,v_target.fulfilled_qty,trim(p_reason)));
  insert into public.audit_log(id,entity_type,entity_id,action,actor_id,details)
    values(v_event,'shipping_order',p_order_id,'ORDER_LINE_CANCELLED',p_actor_id,v_details);
  return v_details || jsonb_build_object('status','cancelled');
end;
$$;
revoke all on function public.cancel_shipping_order_line(uuid,uuid,text,numeric,uuid) from public,anon,authenticated;
grant execute on function public.cancel_shipping_order_line(uuid,uuid,text,numeric,uuid) to service_role;

create function public.guard_deliberately_cancelled_line()
returns trigger language plpgsql set search_path = public as $$
begin
  if tg_op <> 'INSERT' and old.line_cancelled_at is not null then
    if tg_op = 'DELETE' then raise exception 'Cancelled item history cannot be deleted'; end if;
    if new.line_cancelled_at is distinct from old.line_cancelled_at
      or new.line_cancellation_event_id is distinct from old.line_cancellation_event_id
      or new.line_cancellation_reason is distinct from old.line_cancellation_reason
      or new.product_id is distinct from old.product_id
      or new.shipping_order_id is distinct from old.shipping_order_id
      or new.qbo_invoice_line_id is distinct from old.qbo_invoice_line_id
      or new.source_record_id is distinct from old.source_record_id
      or new.ordered_qty is distinct from old.ordered_qty
      or new.approved_qty is distinct from old.approved_qty
      or new.fulfilled_qty is distinct from old.fulfilled_qty
      or new.cancelled_qty is distinct from old.cancelled_qty
      or new.fulfillment_status <> 'CANCELLED' or new.approval_status <> 'REMOVED'
      or new.allocation_status <> 'RELEASED'
      or new.queue_position_start is not null or new.queue_position_count is not null then
      raise exception 'Cancelled items cannot be reactivated or have their quantities/history changed';
    end if;
  end if;
  if tg_op = 'INSERT' and exists(select 1 from public.shipping_order_lines l
    where l.line_cancelled_at is not null and (
      (new.qbo_invoice_line_id is not null and l.qbo_invoice_line_id = new.qbo_invoice_line_id)
      or (new.source_record_id is not null and l.source_record_id = new.source_record_id))) then
    raise exception 'This exact item obligation was cancelled; it cannot be imported again';
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;
create trigger guard_deliberately_cancelled_line before insert or update or delete
  on public.shipping_order_lines for each row execute function public.guard_deliberately_cancelled_line();

create function public.guard_cancelled_line_allocation()
returns trigger language plpgsql set search_path = public as $$
declare v_cancelled_at timestamptz;
begin
  -- Serialize with cancellation: a racing assignment cannot resurrect a reservation.
  select line_cancelled_at into v_cancelled_at from public.shipping_order_lines
    where id = new.shipping_order_line_id for update;
  if v_cancelled_at is not null and new.allocation_status <> 'RELEASED' then
    raise exception 'Cancelled items cannot receive stock or container reservations';
  end if;
  return new;
end;
$$;
create trigger guard_cancelled_line_allocation before insert or update
  on public.inventory_allocations for each row execute function public.guard_cancelled_line_allocation();

-- Reopening a parent must preserve individually cancelled items.
create or replace function public.restore_cancelled_order(
  p_order_id uuid,
  p_reason text default 'Restored after live QuickBooks verification'
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_order public.shipping_orders%rowtype;
  v_voided boolean := false;
  v_restored_lines integer := 0;
  v_product_ids uuid[] := '{}'::uuid[];
  v_reason text := coalesce(nullif(trim(p_reason), ''), 'Restored after live QuickBooks verification');
begin
  select * into v_order
  from public.shipping_orders
  where id = p_order_id
  for update;
  if not found then raise exception 'Order not found'; end if;
  if upper(coalesce(v_order.cancellation_status, '')) <> 'CANCELLED' then
    raise exception 'Only a cancelled order can be restored';
  end if;

  if v_order.source_invoice_id is not null then
    select upper(coalesce(raw_payload->>'PrivateNote', '')) = 'VOIDED'
      into v_voided
    from public.qbo_invoices
    where id = v_order.source_invoice_id;
    if v_voided then
      raise exception 'A voided QuickBooks invoice cannot be restored';
    end if;
  end if;

  -- The parent trigger permits this transaction only; direct updates remain blocked.
  perform set_config('app.allow_cancel_restore', 'on', true);
  update public.shipping_orders
  set cancellation_status = null,
      cancellation_reason = concat('Restored: ', v_reason),
      cancelled_at = null,
      review_status = 'APPROVED'
  where id = p_order_id;

  update public.shipping_order_lines
  set approved_qty = greatest(coalesce(approved_qty, 0), coalesce(ordered_qty, 0)),
      approval_status = case when product_id is null then 'PENDING_REVIEW' else 'APPROVED' end,
      allocation_status = 'UNALLOCATED',
      fulfillment_status = 'PENDING',
      warehouse_status = 'ON_FLOOR',
      queue_position_start = null,
      queue_position_count = null
  where shipping_order_id = p_order_id
    and line_cancelled_at is null
    and coalesce(fulfilled_qty, 0) < greatest(coalesce(approved_qty, 0), coalesce(ordered_qty, 0));
  get diagnostics v_restored_lines = row_count;

  select coalesce(array_agg(distinct product_id) filter (where product_id is not null), '{}'::uuid[])
    into v_product_ids
  from public.shipping_order_lines
  where shipping_order_id = p_order_id;

  insert into public.audit_log(entity_type, entity_id, action, details)
  values ('shipping_order', p_order_id, 'ORDER_RESTORED_AFTER_CANCELLATION', jsonb_build_object(
    'reason', v_reason,
    'restored_line_count', v_restored_lines,
    'product_ids', to_jsonb(v_product_ids),
    'physical_inventory_changed', false,
    'shipment_history_changed', false,
    'allocations_remain_released', true
  ));

  return jsonb_build_object('status', 'restored', 'order_id', p_order_id, 'restored_line_count', v_restored_lines, 'product_ids', to_jsonb(v_product_ids));
end;
$$;

revoke all on function public.restore_cancelled_order(uuid, text) from public, anon, authenticated;
