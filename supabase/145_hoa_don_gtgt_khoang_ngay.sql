-- 145: danh sách xuất hoá đơn GTGT theo khoảng ngày thu, kèm toà và sale phụ trách (anh Trí 04/12/2026).
-- Giao diện lọc theo toà, sale; quyền như vat_daily_report (hd_gtgt ≥ 1). Giữ vat_daily_report cho bản cũ.
create or replace function public.vat_invoice_report(p_from date, p_to date)
returns table(invoice_id uuid, collected_at date, building_id uuid, building_code text, building_address text, room_code text,
              tenant_name text, phone text, id_number text, id_type text, id_address text, amount numeric, content text,
              paid_via text, collected_by_name text, contract_code text, lines jsonb, vat_amount numeric, txn_ref text,
              period date, sale_id uuid, sale_name text)
language plpgsql stable security definer set search_path = public as $$
begin
  if public.perm_level('hd_gtgt') < 1 then
    raise exception 'Chỉ Quản lý hoặc Kế toán xem được danh sách xuất hoá đơn';
  end if;
  if p_from is null or p_to is null or p_to < p_from then raise exception 'Khoảng ngày không hợp lệ'; end if;
  if p_to - p_from > 366 then raise exception 'Chọn khoảng tối đa 1 năm'; end if;
  return query
    with sale as (
      select distinct on (bm.building_id) bm.building_id, p.id, p.full_name
        from public.building_members bm
        join public.profiles p on p.id = bm.user_id and p.is_active
        join public.org_staff s on s.profile_id = p.id and s.team = 'KD tòa nhà' and not s.is_leader
       order by bm.building_id, p.full_name)
    select i.id, i.collected_at, b.id, b.code, b.address, r.code,
           t.full_name, t.phone, t.id_number, t.id_type, t.id_address, i.amount,
           ('Tiền thuê phòng ' || r.code || ' tháng ' || to_char(i.period, 'MM/YYYY'))::text,
           i.paid_via, pr.full_name, c.code, i.lines, i.vat_amount, i.txn_ref,
           i.period, sale.id, sale.full_name
    from public.invoices i
    join public.contracts c on c.id = i.contract_id
    join public.rooms r on r.id = c.room_id
    join public.buildings b on b.id = i.building_id
    join public.tenants t on t.id = c.tenant_id
    left join public.profiles pr on pr.id = i.collected_by
    left join sale on sale.building_id = b.id
    where i.status = 'da_thu' and i.collected_at between p_from and p_to
    order by i.collected_at, b.code, r.code;
end $$;
revoke execute on function public.vat_invoice_report(date, date) from public, anon;
grant execute on function public.vat_invoice_report(date, date) to authenticated;
