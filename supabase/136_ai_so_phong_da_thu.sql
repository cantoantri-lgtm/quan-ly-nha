-- 136 (đã chạy với tên 135_ai_so_phong_da_thu): ai_revenue.monthly thêm số hoá đơn (≈ số phòng) đã thu đủ / chưa thu đủ theo toà, để báo cáo AI lập bảng "số phòng đã thu, chưa thu".
do $$
declare d text; d2 text;
begin
  select pg_get_functiondef('public.ai_revenue(date, date, text)'::regprocedure) into d;
  d2 := replace(d, '''invoices'', count(*),
          ''invoiced'', sum(i.amount),',
    '''invoices'', count(*), ''paid_invoices'', count(*) filter (where i.status = ''da_thu''), ''unpaid_invoices'', count(*) filter (where i.status <> ''da_thu''),
          ''invoiced'', sum(i.amount),');
  d2 := replace(d2, 'monthly = hoá đơn theo kỳ: invoiced = tổng hoá đơn kỳ,',
    'monthly = hoá đơn theo kỳ (mỗi phòng 1 hoá đơn/tháng): invoices = số hoá đơn, paid_invoices = số phòng đã thu đủ, unpaid_invoices = số phòng chưa thu đủ, invoiced = tổng hoá đơn kỳ,');
  if position('paid_invoices' in d2) = 0 or position('unpaid_invoices = số phòng' in d2) = 0 then raise exception 'Không sửa được ai_revenue'; end if;
  execute d2;
end $$;
