-- 174: Báo cáo lợi nhuận lấy từ sổ thu chi toà (building_ledger), mở xuống Toà → Thu / Chi phí / Tiền thuê nhà → từng khoản
--  * Chi gồm mọi khoản chi toà, kể cả khoản "Chưa chi tiền, tạm ghi nhận chi phí" (SQL 173) và ĐNTT / tạm ứng đã duyệt.
--  * Tiền thuê nhà = tiền thuê theo hợp đồng (chia theo ngày của kỳ) + khoản chi nhập tay mục "Tiền thuê nhà".
--  * Tiền cọc thu vào và Hoàn cọc không tính vào lợi nhuận, hiện riêng.
--  * Sổ thu chi: dòng giảm trừ trên hoá đơn (k = 'dieu_chinh') ghi là "Giảm trừ" thay vì "Khác".

do $$
declare d text; a text := 'when ''xe'' then ''Xe'' else ''Khác'' end end category';
begin
  d := pg_get_functiondef('public.building_ledger(uuid,date,date)'::regprocedure);
  if position(a in d) = 0 then raise exception '174: không thấy đoạn cần vá trong building_ledger'; end if;
  d := replace(d, a, 'when ''xe'' then ''Xe'' when ''dieu_chinh'' then ''Giảm trừ'' else ''Khác'' end end category');
  execute d;
end $$;

create or replace function public.report_profit_lines(p_from date, p_to date)
returns table(building_id uuid, building_name text, nhom text, category text, amount numeric, so_dong int)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_payer() then raise exception 'Chỉ Quản lý hoặc Kế toán xem báo cáo lợi nhuận'; end if;
  return query
  select l.building_id, max(l.building_code || ' · ' || b.name),
    case when l.side = 'thu' and l.category = 'Tiền cọc' then 'coc'
         when l.side = 'chi' and l.category = 'Hoàn cọc' then 'coc'
         when l.side = 'chi' and l.category = 'Tiền thuê nhà' then 'thue_nha'
         else l.side end,
    l.category,
    sum(case when l.side = 'chi' and l.category = 'Hoàn cọc' then -l.amount else l.amount end),
    count(*)::int
  from public.building_ledger(null, p_from, p_to) l join public.buildings b on b.id = l.building_id
  group by l.building_id, 3, l.category;
end $$;
revoke execute on function public.report_profit_lines(date, date) from public, anon;
grant execute on function public.report_profit_lines(date, date) to authenticated;

create or replace function public.report_profit(p_from date, p_to date)
returns table(building_id uuid, building_name text, thu numeric, chi numeric, thue_nha numeric, loi_nhuan numeric, tien_coc numeric)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_payer() then raise exception 'Chỉ Quản lý hoặc Kế toán xem báo cáo lợi nhuận'; end if;
  if p_from is null or p_to is null or p_to < p_from then raise exception 'Khoảng ngày không hợp lệ'; end if;
  return query
  with l as (select * from public.report_profit_lines(p_from, p_to)),
  s as (
    select l.building_id bid,
      coalesce(sum(l.amount) filter (where l.nhom = 'thu'), 0) thu,
      coalesce(sum(l.amount) filter (where l.nhom = 'chi'), 0) chi,
      coalesce(sum(l.amount) filter (where l.nhom = 'thue_nha'), 0) thue,
      coalesce(sum(l.amount) filter (where l.nhom = 'coc'), 0) coc
    from l group by l.building_id
  )
  select b.id, b.code || ' · ' || b.name, coalesce(s.thu, 0), coalesce(s.chi, 0), coalesce(s.thue, 0),
    coalesce(s.thu, 0) - coalesce(s.chi, 0) - coalesce(s.thue, 0), coalesce(s.coc, 0)
  from public.buildings b left join s on s.bid = b.id
  order by b.code;
end $$;
