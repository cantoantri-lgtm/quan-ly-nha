-- 143: thuế GTGT tiền nước, phí dịch vụ 8% (anh Trí 04/12/2026) + dữ liệu cho file mẫu xuất hoá đơn.
-- - invoice_lines: dòng nước 5% → 8%, phí dịch vụ 10% → 8% (điện đã 8%).
-- - checkout_do_finish: dòng điện, nước, dịch vụ của hoá đơn quyết toán khi trả phòng 10% → 8%.
-- - Hoá đơn từ kỳ 11/2026: tính lại tiền trước thuế, tiền thuế của dòng điện, nước, dịch vụ theo 8%.
--   Số tiền khách trả (amount) giữ nguyên nên không mất trạng thái đã chốt.
-- - vat_daily_report: trả thêm kỳ hoá đơn, địa chỉ toà, loại giấy tờ để điền file mẫu hoá đơn.

do $$
declare d text; d2 text;
begin
  select pg_get_functiondef('public.invoice_lines(uuid, date)'::regprocedure) into d;
  d2 := replace(replace(d, 'n * wp, 5);', 'n * wp, 8);'), 'null, sp, 10);', 'null, sp, 8);');
  if position('null, sp, 8);' in d2) = 0 then raise exception 'invoice_lines: không đổi được phí dịch vụ'; end if;
  if d2 = d then raise exception 'invoice_lines đổi khác dự kiến'; end if;
  execute d2;

  select pg_get_functiondef(p.oid) into d from pg_proc p
   where p.pronamespace = 'public'::regnamespace and p.proname = 'checkout_do_finish';
  d2 := replace(d, 'l->>''label'', null, (l->>''amount'')::numeric, 10);',
                   'l->>''label'', null, (l->>''amount'')::numeric, case when l->>''k'' in (''dien'', ''nuoc'', ''dich_vu'') then 8 else 10 end);');
  if d2 = d then raise exception 'checkout_do_finish đổi khác dự kiến'; end if;
  execute d2;
end $$;

-- Tính lại dòng điện, nước, dịch vụ theo 8% cho hoá đơn từ kỳ 11/2026
update public.invoices i
   set lines = n.lines,
       vat_amount = (select sum(coalesce((x->>'vat')::numeric, 0)) from jsonb_array_elements(n.lines) x)
  from (
    select i2.id,
           jsonb_agg(case when jsonb_typeof(x) = 'object' and x->>'k' in ('dien', 'nuoc', 'dich_vu') and (x->>'rate')::numeric <> 8
                          then x || jsonb_build_object('rate', 8,
                                    'pre', round((x->>'amount')::numeric / 1.08),
                                    'vat', (x->>'amount')::numeric - round((x->>'amount')::numeric / 1.08))
                          else x end order by o) as lines
      from public.invoices i2, jsonb_array_elements(i2.lines) with ordinality as e(x, o)
     where i2.period >= date '2026-11-01'
       and exists (select 1 from jsonb_array_elements(i2.lines) y
                    where jsonb_typeof(y) = 'object' and y->>'k' in ('dien', 'nuoc', 'dich_vu') and (y->>'rate')::numeric <> 8)
     group by i2.id
  ) n
 where n.id = i.id;

drop function if exists public.vat_daily_report(date);
create function public.vat_daily_report(p_date date)
returns table(invoice_id uuid, collected_at date, building_code text, room_code text, tenant_name text, phone text,
              id_number text, id_address text, amount numeric, content text, paid_via text, collected_by_name text,
              contract_code text, lines jsonb, vat_amount numeric, txn_ref text,
              period date, building_address text, id_type text)
language plpgsql stable security definer set search_path = public as $$
begin
  if public.perm_level('hd_gtgt') < 1 then
    raise exception 'Chỉ Quản lý hoặc Kế toán xem được danh sách xuất hoá đơn';
  end if;
  return query
    select i.id, i.collected_at, b.code, r.code, t.full_name, t.phone, t.id_number, t.id_address,
           i.amount,
           ('Tiền thuê phòng ' || r.code || ' tháng ' || to_char(i.period, 'MM/YYYY'))::text,
           i.paid_via, p.full_name, c.code, i.lines, i.vat_amount, i.txn_ref,
           i.period, b.address, t.id_type
    from public.invoices i
    join public.contracts c on c.id = i.contract_id
    join public.rooms r on r.id = c.room_id
    join public.buildings b on b.id = i.building_id
    join public.tenants t on t.id = c.tenant_id
    left join public.profiles p on p.id = i.collected_by
    where i.status = 'da_thu' and i.collected_at = p_date
    order by b.code, r.code;
end $$;
revoke execute on function public.vat_daily_report(date) from public, anon;
grant execute on function public.vat_daily_report(date) to authenticated;
