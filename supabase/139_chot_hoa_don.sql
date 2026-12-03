-- 139: hoá đơn tháng "tạm tính" cho đến khi sale chốt số tiền (anh Trí 03/12/2026).
-- - finalized_at/finalized_by: lúc sale chốt. Số tiền đổi sau khi chốt (app tính lại, điều chỉnh) thì về tạm tính.
-- - invoice_finalize(p_invoice): sale phụ trách toà, Giám sát, Kế toán, Quản lý chốt; báo khách số tiền và mã QR.
-- - customer_invoices, invoice_pay_info trả thêm finalized để khách thấy "Tạm tính" / số đã chốt.
alter table public.invoices add column if not exists finalized_at timestamptz;
alter table public.invoices add column if not exists finalized_by uuid references public.profiles(id);

create or replace function public.tg_invoices_finalize_reset() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.amount is distinct from old.amount and coalesce(current_setting('app.invoice_finalize', true), '') <> '1' then
    new.finalized_at := null; new.finalized_by := null;
  end if;
  if auth.uid() is not null and coalesce(current_setting('app.invoice_finalize', true), '') <> '1'
     and (new.finalized_at is distinct from old.finalized_at or new.finalized_by is distinct from old.finalized_by)
     and new.amount is not distinct from old.amount then
    new.finalized_at := old.finalized_at; new.finalized_by := old.finalized_by;   -- chỉ chốt qua invoice_finalize
  end if;
  return new;
end $$;
drop trigger if exists invoices_finalize_reset on public.invoices;
create trigger invoices_finalize_reset before update on public.invoices for each row execute function public.tg_invoices_finalize_reset();
revoke execute on function public.tg_invoices_finalize_reset() from public, anon, authenticated;

create or replace function public.invoice_finalize(p_invoice uuid) returns void
language plpgsql security definer set search_path = public as $$
declare i public.invoices; rm text; tid uuid; u uuid;
begin
  select * into i from public.invoices where id = p_invoice for update;
  if not found then raise exception 'Không tìm thấy hoá đơn'; end if;
  if not (public.is_payer() or public.can_manage_building(i.building_id) or public.can_edit_building(i.building_id)) then
    raise exception 'Chỉ Sale phụ trách toà, Giám sát, Kế toán hoặc Quản lý chốt hoá đơn';
  end if;
  if i.status <> 'chua_thu' then raise exception 'Hoá đơn đã thu hoặc đã huỷ'; end if;
  perform set_config('app.invoice_finalize', '1', true);
  perform set_config('app.invoice_refresh', '1', true);
  update public.invoices set finalized_at = now(), finalized_by = auth.uid() where id = i.id;
  perform set_config('app.invoice_refresh', '', true);
  perform set_config('app.invoice_finalize', '', true);
  select r.code, c.tenant_id into rm, tid from public.contracts c join public.rooms r on r.id = c.room_id where c.id = i.contract_id;
  for u in select cp.id from public.customer_profiles cp where cp.tenant_id = tid loop
    perform public.notify(u, 'khac', 'Hoá đơn tháng ' || to_char(i.period, 'MM/YYYY') || ' đã chốt',
      'Phòng ' || rm || ': ' || to_char(i.amount, 'FM999G999G999G999') || ' đ. Mở mục Thanh toán để xem chi tiết và quét mã QR.',
      'bill', i.id, 'inv-fin-' || i.id || '-' || extract(epoch from now())::bigint);
  end loop;
end $$;
revoke execute on function public.invoice_finalize(uuid) from public, anon;
grant execute on function public.invoice_finalize(uuid) to authenticated;

-- Hoá đơn chưa thu mà sale đã điều chỉnh tay trước đây: coi như đã chốt
update public.invoices set finalized_at = now()
 where status = 'chua_thu' and finalized_at is null
   and exists (select 1 from jsonb_array_elements(coalesce(lines, '[]'::jsonb)) x where jsonb_typeof(x) = 'object' and x->>'k' = 'dieu_chinh');

-- Khách: thêm cột finalized
drop function if exists public.customer_invoices(uuid);
create function public.customer_invoices(p_customer uuid default null)
returns table(id uuid, period date, amount numeric, due_date date, status text, pay_code text, lines jsonb, paid_via text, txn_ref text, collected_at date, room_code text, finalized boolean)
language plpgsql stable security definer set search_path = public as $$
declare c uuid := coalesce(p_customer, auth.uid());
begin
  if not public.customer_access_ok(c) then raise exception 'Không có quyền xem'; end if;
  return query
    select i.id, i.period, i.amount, i.due_date, i.status::text, i.pay_code,
           (select coalesce(jsonb_agg(case when jsonb_typeof(x) = 'object' and x->>'k' = 'dieu_chinh'
                    then jsonb_build_object('k', 'dieu_chinh', 'label', 'Điều chỉnh' || coalesce(' · ' || public.adjust_cat_label(x->>'cat'), ''), 'amount', x->'amount')
                    else x - 'by' - 'at' end), '[]'::jsonb) from jsonb_array_elements(coalesce(i.lines, '[]'::jsonb)) x),
           i.paid_via, i.txn_ref, i.collected_at, r.code, (i.finalized_at is not null or i.status = 'da_thu')
      from public.customer_profiles cp
      join public.contracts k on k.tenant_id = cp.tenant_id
      join public.invoices i on i.contract_id = k.id and i.status <> 'huy'
      join public.rooms r on r.id = k.room_id
     where cp.id = c
     order by i.period desc;
end $$;
revoke execute on function public.customer_invoices(uuid) from public, anon;
grant execute on function public.customer_invoices(uuid) to authenticated;

do $$
declare d text; d2 text;
begin
  select pg_get_functiondef('public.invoice_pay_info(text)'::regprocedure) into d;
  d2 := replace(d, '''transfer_note'', i.transfer_note,', '''transfer_note'', i.transfer_note, ''finalized'', (i.finalized_at is not null or i.status = ''da_thu''),');
  if d2 = d then raise exception 'Không sửa được invoice_pay_info'; end if;
  execute d2;
end $$;
