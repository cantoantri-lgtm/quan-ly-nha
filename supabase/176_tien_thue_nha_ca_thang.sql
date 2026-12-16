-- 176: Tiền thuê toà ghi nhận đủ cả tháng (không chia theo ngày) và không tính trùng với khoản nhập tay.
--  * Sổ thu chi toà / báo cáo lợi nhuận: tiền thuê theo HĐ ("Chi phí & thuê nhà") ghi đủ 1 tháng vào ngày 01 của tháng.
--    Xem trong một tháng (vd 01/12–16/12) thì tính đủ tháng đó; xem nhiều tháng thì tính các tháng có ngày 01 nằm trong kỳ.
--  * Toà đã nhập tay khoản chi "Tiền thuê nhà" trong tháng → dùng số nhập tay, bỏ số tự động của tháng đó.
--  * Báo cáo kinh doanh (biz_report): như trên, khoản nhập tay "Tiền thuê nhà" không cộng thêm vào chi vận hành.
do $$
declare d text;
  a1 text := 'round(rt.monthly_rent * (least(p_to, (m.ms + interval ''1 month'')::date - 1) - greatest(p_from, m.ms) + 1)
            / extract(day from ((m.ms + interval ''1 month'')::date - 1))::numeric, 0)';
  a2 text := '    where rt.monthly_rent > 0
  ),';
  b1 text := 'e.spent_on >= m.m and e.spent_on < (m.m + interval ''1 month'')), 0) c_ops';
  b2 text := 'coalesce((select r.monthly_rent from public.building_rents r where r.building_id = bs.id and r.effective_from <= m.m order by r.effective_from desc limit 1), 0) c_rent';
begin
  d := pg_get_functiondef('public.building_ledger(uuid,date,date)'::regprocedure);
  if position(a1 in d) = 0 or position(a2 in d) = 0 then raise exception '176: không thấy đoạn cần vá trong building_ledger'; end if;
  d := replace(d, a1, 'rt.monthly_rent');
  d := replace(d, a2, '    where rt.monthly_rent > 0
      and (m.ms >= p_from or date_trunc(''month'', p_from) = date_trunc(''month'', p_to))
      and not exists (select 1 from public.building_expenses x where x.building_id = bl.id and x.category = ''Tiền thuê nhà''
                        and x.spent_on >= m.ms and x.spent_on < (m.ms + interval ''1 month''))
  ),');
  execute d;

  d := pg_get_functiondef('public.biz_report(date,date)'::regprocedure);
  if position(b1 in d) = 0 or position(b2 in d) = 0 then raise exception '176: không thấy đoạn cần vá trong biz_report'; end if;
  d := replace(d, b1, 'e.spent_on >= m.m and e.spent_on < (m.m + interval ''1 month'') and e.category <> ''Tiền thuê nhà''), 0) c_ops');
  d := replace(d, b2, 'coalesce((select sum(e.amount) from public.building_expenses e where e.building_id = bs.id and e.category = ''Tiền thuê nhà''
                 and e.spent_on >= m.m and e.spent_on < (m.m + interval ''1 month'')),
               (select r.monthly_rent from public.building_rents r where r.building_id = bs.id and r.effective_from <= m.m order by r.effective_from desc limit 1), 0) c_rent');
  execute d;
end $$;
