-- Synthetic constraints/workflow test. Always roll back; never exercise QBO or real stock.
begin;
do $$
declare
  p uuid := gen_random_uuid(); c uuid := gen_random_uuid(); i uuid := gen_random_uuid();
  q1 uuid := gen_random_uuid(); q2 uuid := gen_random_uuid();
  o1 uuid := gen_random_uuid(); o2 uuid := gen_random_uuid(); o3 uuid := gen_random_uuid();
  l1 uuid := gen_random_uuid(); l2 uuid := gen_random_uuid(); l3 uuid := gen_random_uuid();
  legacy_invoice uuid := gen_random_uuid(); legacy_qbo uuid := gen_random_uuid(); legacy_order uuid := gen_random_uuid(); legacy_line uuid := gen_random_uuid(); legacy_shadow uuid := gen_random_uuid();
  a uuid; result jsonb; repeated jsonb; before_hash text; after_hash text;
  blocked boolean; n integer;
begin
  -- Real OCC login generates a random session UUID with no access_users row.
  a := gen_random_uuid();
  select md5(string_agg(to_jsonb(t)::text,'' order by id)) into before_hash from public.inventory_transactions t;
  insert into public.products(id,sku,canonical_name) values(p,'OCC-ROLLBACK-'||p,'Synthetic cancellation test');
  insert into public.containers(id,container_number) values(c,'OCC-ROLLBACK-'||c);
  insert into public.qbo_invoices(id,qbo_invoice_id,invoice_number,payment_status,total_amount,raw_payload)
    values(i,'OCC-ROLLBACK-'||i,'OCC-ROLLBACK','Paid',400,
      '{"Line":[{"Id":"1","SalesItemLineDetail":{"Qty":3}},{"Id":"2","SalesItemLineDetail":{"Qty":1}}],"Balance":0}');
  insert into public.qbo_invoice_lines(id,qbo_invoice_id,qbo_line_id,product_id,ordered_qty)
    values(q1,i,'1',p,3),(q2,i,'2',p,1);
  insert into public.shipping_orders(id,source_invoice_id,review_status,source_type)
    values(o1,i,'APPROVED','QBO_INVOICE'),(o2,i,'APPROVED','MANUAL'),(o3,i,'APPROVED','INTERNAL');
  insert into public.shipping_order_lines(id,shipping_order_id,qbo_invoice_line_id,product_id,ordered_qty,approved_qty,fulfilled_qty,approval_status,warehouse_status,fulfillment_status,queue_position_start,queue_position_count)
    values(l1,o1,q1,p,3,3,1,'APPROVED','IN_WAREHOUSE','PARTIALLY_FULFILLED',1,2),
          (l2,o2,q1,p,3,3,1,'APPROVED','ASSIGNED_TO_INBOUND','PARTIALLY_FULFILLED',1,2),
          (l3,o1,q2,p,1,1,0,'APPROVED','ON_FLOOR','PENDING',3,1);
  insert into public.inventory_allocations(shipping_order_line_id,product_id,source_type,container_id,quantity)
    values(l1,p,'FLOOR',null,2),(l2,p,'CONTAINER',c,2),(l3,p,'FLOOR',null,1);
  blocked := false;
  begin perform public.cancel_shipping_order_line(o2,l1,'Wrong parent',2,a,'Synthetic signed-in employee');
  exception when no_data_found then blocked := true; end;
  if not blocked then raise exception 'Cross-order cancellation was accepted'; end if;
  blocked := false;
  begin perform public.cancel_shipping_order_line(o1,l1,'Stale quantity',3,a,'Synthetic signed-in employee');
  exception when others then if sqlerrm like '%remaining quantity changed%' then blocked := true; else raise; end if; end;
  if not blocked then raise exception 'Stale quantity was accepted'; end if;
  result := public.cancel_shipping_order_line(o1,l1,'Customer cancelled this lift only',2,a,'Synthetic signed-in employee');
  repeated := public.cancel_shipping_order_line(o2,l2,'Retry must reuse original evidence',2,a,'Synthetic signed-in employee');
  if result->>'actor_session_id' is distinct from a::text or result->>'actor_name' <> 'Synthetic signed-in employee' then raise exception 'Signed-session identity missing from audit'; end if;
  if exists(select 1 from public.audit_log where id=(result->>'event_id')::uuid and actor_id is not null) then raise exception 'Synthetic session was treated as employee FK'; end if;
  if result->>'event_id' is distinct from repeated->>'event_id' then raise exception 'Cancellation replay created another event'; end if;
  select count(*) into n from public.shipping_order_lines where id in(l1,l2)
    and cancelled_qty=2 and fulfilled_qty=1 and ordered_qty=3 and approved_qty=3
    and fulfillment_status='CANCELLED' and approval_status='REMOVED' and allocation_status='RELEASED'
    and queue_position_start is null and queue_position_count is null and line_cancelled_at is not null;
  if n <> 2 then raise exception 'Cancellation quantities/history/duplicates incorrect'; end if;
  if exists(select 1 from public.inventory_allocations where shipping_order_line_id in(l1,l2) and allocation_status <> 'RELEASED') then raise exception 'Reservation survived cancellation'; end if;
  if not exists(select 1 from public.shipping_order_lines where id=l3 and fulfillment_status='PENDING' and fulfilled_qty=0 and cancelled_qty=0)
    or not exists(select 1 from public.inventory_allocations where shipping_order_line_id=l3 and allocation_status='ALLOCATED') then raise exception 'Other same-SKU invoice row changed'; end if;
  if (select count(*) from public.audit_log where action='ORDER_LINE_CANCELLED' and id=(result->>'event_id')::uuid) <> 1 then raise exception 'Audit not idempotent'; end if;
  if not exists(select 1 from public.reviewed_obligation_resolutions where qbo_invoice_line_id=q1::text and resolution_type='CANCELLED_CLOSED' and status='ACTIVE') then raise exception 'Exact obligation is not durably closed'; end if;
  blocked := false;
  begin update public.shipping_order_lines set fulfillment_status='PENDING',approval_status='APPROVED' where id=l1;
  exception when others then if sqlerrm like '%cannot be reactivated%' then blocked := true; else raise; end if; end;
  if not blocked then raise exception 'Refresh reactivated cancellation'; end if;
  blocked := false;
  begin update public.shipping_order_lines set fulfilled_qty=3 where id=l1;
  exception when others then if sqlerrm like '%cannot be reactivated%' then blocked := true; else raise; end if; end;
  if not blocked then raise exception 'Cancelled item could be fulfilled again'; end if;
  blocked := false;
  begin insert into public.inventory_allocations(shipping_order_line_id,product_id,quantity) values(l1,p,1);
  exception when others then if sqlerrm like '%cannot receive stock%' then blocked := true; else raise; end if; end;
  if not blocked then raise exception 'Cancelled item received allocation'; end if;
  blocked := false;
  begin insert into public.shipping_order_lines(shipping_order_id,qbo_invoice_line_id,product_id,ordered_qty) values(o3,q1,p,3);
  exception when others then if sqlerrm like '%cannot be imported again%' then blocked := true; else raise; end if; end;
  if not blocked then raise exception 'Cancelled item was imported again'; end if;
  blocked := false;
  begin delete from public.shipping_order_lines where id=l1;
  exception when others then if sqlerrm like '%cannot be deleted%' then blocked := true; else raise; end if; end;
  if not blocked then raise exception 'Cancellation evidence was deleted'; end if;
  -- Memo retries may update their own delivery status without reopening demand.
  update public.shipping_order_lines set line_cancellation_memo_status='FAILED',line_cancellation_memo_error='Synthetic outage' where id=l1;
  update public.shipping_order_lines set line_cancellation_memo_status='SYNCED',line_cancellation_memo_error=null where id=l1;
  perform public.cancel_voided_order(o1,'Synthetic parent close');
  perform public.restore_cancelled_order(o1,'Synthetic parent reopen');
  if not exists(select 1 from public.shipping_order_lines where id=l1 and fulfillment_status='CANCELLED' and cancelled_qty=2 and fulfilled_qty=1) then raise exception 'Parent reopen restored cancelled item'; end if;
  if not exists(select 1 from public.shipping_order_lines where id=l3 and fulfillment_status='PENDING') then raise exception 'Parent reopen failed to restore the other item'; end if;
  -- Legacy evidence and an existing QBO copy on the same parent must both
  -- close without violating the unique invoice-line key or rewriting shipments.
  insert into public.qbo_invoices(id,qbo_invoice_id,raw_payload) values(legacy_invoice,'OCC-ROLLBACK-'||legacy_invoice,'{"Line":[{"Id":"1","SalesItemLineDetail":{"Qty":3}}]}');
  insert into public.qbo_invoice_lines(id,qbo_invoice_id,qbo_line_id,product_id,ordered_qty) values(legacy_qbo,legacy_invoice,'1',p,3);
  insert into public.shipping_orders(id,source_invoice_id,review_status) values(legacy_order,legacy_invoice,'APPROVED');
  insert into public.shipping_order_lines(id,shipping_order_id,product_id,qbo_invoice_line_id,ordered_qty,approved_qty,fulfilled_qty,approval_status,fulfillment_status)
    values(legacy_line,legacy_order,p,null,3,3,1,'APPROVED','PARTIALLY_FULFILLED'),(legacy_shadow,legacy_order,p,legacy_qbo,3,3,0,'APPROVED','PENDING');
  result := public.cancel_shipping_order_line(legacy_order,legacy_line,'Synthetic exact legacy cancellation',2,a,'Synthetic signed-in employee');
  if (select count(*) from public.shipping_order_lines where id in(legacy_line,legacy_shadow) and line_cancellation_event_id=(result->>'event_id')::uuid and fulfillment_status='CANCELLED') <> 2 then raise exception 'Legacy QBO duplicate did not close'; end if;
  if (select fulfilled_qty from public.shipping_order_lines where id=legacy_line) <> 1 or (select fulfilled_qty from public.shipping_order_lines where id=legacy_shadow) <> 0 then raise exception 'Legacy shipment history changed'; end if;
  select md5(string_agg(to_jsonb(t)::text,'' order by id)) into after_hash from public.inventory_transactions t;
  if before_hash is distinct from after_hash then raise exception 'Cancellation changed physical stock'; end if;
  if has_function_privilege('anon','public.cancel_shipping_order_line(uuid,uuid,text,numeric,uuid,text)','execute')
    or has_function_privilege('authenticated','public.cancel_shipping_order_line(uuid,uuid,text,numeric,uuid,text)','execute') then raise exception 'Unauthorised cancellation RPC grant'; end if;
end;
$$;
rollback;
