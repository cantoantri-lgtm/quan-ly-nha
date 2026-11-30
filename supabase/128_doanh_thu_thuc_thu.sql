-- 128: Doanh thu = tiền thực thu trong tháng; công nợ = quá hạn ngày 3 chưa thu (chốt 30/11/2026)
--  * Doanh thu tháng = hoá đơn đã thu (theo ngày thu) + phiếu thu khách đã xác nhận (trừ tiền cọc, trừ phiếu cha
--    nhận phòng vì tiền đã tách ra hoá đơn và khoản cọc) + thu khác của toà.
--  * Tiền cọc là dòng riêng "cọc nhận trong tháng", không tính vào doanh thu.
--  * Dữ liệu app bắt đầu 01/11/2026: tiền thu trước ngày này (hoá đơn T11 khách trả cuối T10) tính vào tháng 11.
--  * Hạn thu ngày 3 cho mọi hợp đồng (hoá đơn đã lập giữ hạn cũ; từ hoá đơn tháng 12 hạn 03/12).
--  * Chưa thu, chưa quá hạn (ngày 1–3) = phải thu chưa đến hạn; từ ngày 4 = công nợ quá hạn.
--  * Báo cáo tháng đã qua chốt công nợ tại cuối tháng đó (khách trả sau thì vẫn là nợ của tháng đó).

-- Ngày ghi nhận doanh thu: không sớm hơn ngày bắt đầu dữ liệu app
create or replace function public.rev_day(p date) returns date language sql immutable as $$
  select greatest(p, date '2026-11-01')
$$;
create or replace function public.rev_day(p timestamptz) returns date language sql immutable as $$
  select greatest((p at time zone 'Asia/Ho_Chi_Minh')::date, date '2026-11-01')
$$;

-- Tiền thực thu trong khoảng ngày, theo danh sách toà (null = mọi toà)
create or replace function public.cash_revenue(p_from date, p_to date, p_buildings uuid[] default null) returns jsonb
language sql stable security definer set search_path = public as $$
  with inv as (select coalesce(sum(i.amount), 0) s from public.invoices i
                where i.status = 'da_thu' and public.rev_day(i.collected_at) between p_from and p_to
                  and (p_buildings is null or i.building_id = any(p_buildings))),
       bil as (select coalesce(sum(cb.amount) filter (where cb.kind not in ('tien_coc', 'nhan_phong')), 0) s,
                      coalesce(sum(cb.amount) filter (where cb.kind = 'tien_coc'), 0) dep
                 from public.customer_bills cb
                where cb.status = 'da_thanh_toan' and public.rev_day(cb.confirmed_at) between p_from and p_to
                  and (p_buildings is null or cb.building_id = any(p_buildings))),
       oth as (select coalesce(sum(x.amount), 0) s from public.building_incomes x
                where public.rev_day(x.received_on) between p_from and p_to
                  and (p_buildings is null or x.building_id = any(p_buildings)))
  select jsonb_build_object('invoices', inv.s, 'bills', bil.s, 'other', oth.s, 'total', inv.s + bil.s + oth.s, 'deposit', bil.dep)
    from inv, bil, oth
$$;
revoke execute on function public.cash_revenue(date, date, uuid[]) from public, anon, authenticated;

-- Hạn thu ngày 3
alter table public.contracts alter column billing_day set default 3;
update public.contracts set billing_day = 3 where status in ('hieu_luc', 'cho_thanh_toan') and billing_day <> 3;

-- ---------- Báo cáo kinh doanh ----------
drop function if exists public.biz_report(date, date);
create function public.biz_report(p_from date, p_to date)
returns table(month date, building_id uuid, code text, name text, active boolean,
  sale_id uuid, sale_name text, lead_id uuid, lead_name text,
  rooms_total int, rooms_rented int, revenue numeric, revenue_rent numeric, revenue_other numeric, revenue_deposit numeric,
  collected numeric, cost numeric, cost_ops numeric, cost_rent numeric, overdue numeric, overdue_n int, source text,
  due_soon numeric, due_soon_n int)
language sql stable security definer set search_path = public as $$
  with m as (
    select g::date m, least((g + interval '1 month' - interval '1 day')::date, (now() at time zone 'Asia/Ho_Chi_Minh')::date) ref
    from generate_series(date_trunc('month', p_from), date_trunc('month', least(p_to, (now() at time zone 'Asia/Ho_Chi_Minh')::date)), interval '1 month') g
  ),
  t as (select * from public.biz_sales_tree()),
  bs as (select b.*, (b.status = 'hoat_dong') act from public.buildings b where public.app_role() is not null and public.can_access_building(b.id)),
  live as (
    select m.m, m.ref, bs.id bid,
      case when bs.act then (select count(*) from public.rooms r where r.building_id = bs.id)::int else 0 end rt,
      (select count(distinct c.room_id) from public.contracts c where c.building_id = bs.id and c.start_date <= m.ref
        and (c.status = 'hieu_luc' or (c.status = 'da_ket_thuc' and c.end_date >= m.ref)))::int rr,
      public.cash_revenue(m.m, (m.m + interval '1 month' - interval '1 day')::date, array[bs.id]) cash,
      coalesce((select sum(e.amount) from public.building_expenses e where e.building_id = bs.id and e.spent_on >= m.m and e.spent_on < (m.m + interval '1 month')), 0) c_ops,
      coalesce((select r.monthly_rent from public.building_rents r where r.building_id = bs.id and r.effective_from <= m.m order by r.effective_from desc limit 1), 0) c_rent
    from m cross join bs where m.m >= date '2026-11-01'
  ),
  -- Hoá đơn chưa thu tại ngày chốt (khách trả sau ngày chốt vẫn tính là chưa thu ở tháng đó)
  open_inv as (
    select l.m, l.bid, i.amount, i.due_date < l.ref late
      from live l join public.invoices i on i.building_id = l.bid and i.period <= l.m and i.status <> 'huy'
     where i.status = 'chua_thu' or (i.status = 'da_thu' and i.collected_at > l.ref)
  ),
  hist as (
    select m.m, bs.id bid,
      case when bs.act then coalesce(h.rooms_total, (select count(*) from public.rooms r where r.building_id = bs.id)::int) else 0 end rt,
      coalesce(h.rooms_rented, 0) rr, coalesce(h.revenue, 0) rv, coalesce(h.cost, 0) cs
    from m cross join bs left join public.report_history h on h.building_id = bs.id and h.period = m.m
    where m.m < date '2026-11-01'
  )
  select l.m, bs.id, bs.code, bs.name, bs.act, t.sale_id, t.sale_name, t.lead_id, t.lead_name,
    l.rt, least(l.rr, l.rt),
    (l.cash->>'total')::numeric, (l.cash->>'invoices')::numeric + (l.cash->>'bills')::numeric, (l.cash->>'other')::numeric, (l.cash->>'deposit')::numeric,
    (l.cash->>'total')::numeric, l.c_ops + l.c_rent, l.c_ops, l.c_rent,
    coalesce((select sum(o.amount) from open_inv o where o.m = l.m and o.bid = l.bid and o.late), 0),
    (select count(*) from open_inv o where o.m = l.m and o.bid = l.bid and o.late)::int, 'app',
    coalesce((select sum(o.amount) from open_inv o where o.m = l.m and o.bid = l.bid and not o.late), 0),
    (select count(*) from open_inv o where o.m = l.m and o.bid = l.bid and not o.late)::int
  from live l join bs on bs.id = l.bid left join t on t.building_id = bs.id
  union all
  select h.m, bs.id, bs.code, bs.name, bs.act, t.sale_id, t.sale_name, t.lead_id, t.lead_name,
    h.rt, least(h.rr, h.rt), h.rv, h.rv, 0, 0, h.rv, h.cs, h.cs, 0, 0, 0, 'lich_su', 0, 0
  from hist h join bs on bs.id = h.bid left join t on t.building_id = bs.id
  order by 1, 3
$$;
revoke all on function public.biz_report(date, date) from public, anon;
grant execute on function public.biz_report(date, date) to authenticated, service_role;

-- Phân tích AI đã lưu theo cách tính cũ: xoá để lập lại
delete from public.ai_biz_reports;

-- ---------- Báo cáo AI tổng quan (thẻ Doanh thu, Công nợ) ----------
create or replace function public.ai_kpis(p_period text default 'thang') returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  t date := public.ai_today();
  s date; ps date; pe date; n int; cur jsonb; prv jsonb;
begin
  perform public.ai_guard();
  s := case p_period
         when 'ngay' then t
         when 'tuan' then date_trunc('week', t)::date
         when 'quy'  then date_trunc('quarter', t)::date
         else date_trunc('month', t)::date end;
  n := t - s;
  ps := case p_period
          when 'ngay' then t - 1
          when 'tuan' then s - 7
          when 'quy'  then (s - interval '3 month')::date
          else (s - interval '1 month')::date end;
  pe := ps + n;
  cur := public.cash_revenue(s, t, null);
  prv := public.cash_revenue(ps, pe, null);
  return jsonb_build_object(
    'as_of', t, 'period', p_period, 'from', s, 'to', t, 'prev_from', ps, 'prev_to', pe,
    'revenue', jsonb_build_object(
      'collected', (cur->>'total')::numeric,
      'collected_prev', (prv->>'total')::numeric,
      'deposit', (cur->>'deposit')::numeric,
      'detail', cur,
      'invoiced', (select coalesce(sum(i.amount), 0) from public.invoices i
                     where i.status <> 'huy' and i.period between date_trunc('month', s)::date and t),
      'note', 'collected = doanh thu thực thu (hoá đơn theo ngày thu, phiếu thu khách, thu khác), không gồm tiền cọc'),
    'occupancy', (select jsonb_build_object('rooms', count(*), 'occupied', count(*) filter (where status = 'dang_o'),
        'vacant', count(*) filter (where status = 'trong'),
        'expiring_30d', (select count(*) from public.contracts c where c.status = 'hieu_luc' and c.end_date between t and t + 30),
        'new_contracts', (select count(*) from public.contracts c where c.status in ('hieu_luc', 'da_ket_thuc') and c.start_date between s and t))
      from public.rooms),
    'debt', (select jsonb_build_object('amount', coalesce(sum(i.amount - coalesce(i.paid_amount, 0)), 0), 'invoices', count(*),
        'over_15_days', coalesce(sum(i.amount - coalesce(i.paid_amount, 0)) filter (where t - i.due_date > 15), 0))
      from public.invoices i where i.status = 'chua_thu' and i.due_date < t),
    'not_due', (select jsonb_build_object('amount', coalesce(sum(i.amount), 0), 'invoices', count(*))
      from public.invoices i where i.status = 'chua_thu' and i.due_date >= t),
    'costs', jsonb_build_object(
      'amount', (select coalesce(sum(q.amount), 0) from public.requests q where q.kind in ('thanh_toan', 'tam_ung')
                  and q.status in ('da_duyet', 'hoan_tat') and coalesce(q.doc_date, q.created_at::date) between s and t),
      'amount_prev', (select coalesce(sum(q.amount), 0) from public.requests q where q.kind in ('thanh_toan', 'tam_ung')
                  and q.status in ('da_duyet', 'hoan_tat') and coalesce(q.doc_date, q.created_at::date) between ps and pe),
      'pending', (select coalesce(sum(amount), 0) from public.requests where kind in ('thanh_toan', 'tam_ung') and status = 'cho_duyet')),
    'projects', (select jsonb_build_object('running', count(*),
        'late', count(*) filter (where ((public.ai_project_progress(p.id)->>'planned_pct')::int - (public.ai_project_progress(p.id)->>'actual_pct')::int) >= 5))
      from public.projects p where p.status in ('ke_hoach', 'dang_thuc_hien')),
    'tasks', (select jsonb_build_object('open', count(*) filter (where status <> 'xong'),
        'overdue', count(*) filter (where status <> 'xong' and due_date < t),
        'done', count(*) filter (where status = 'xong' and (completed_at at time zone 'Asia/Ho_Chi_Minh')::date between s and t))
      from public.tasks where parent_id is null)
  );
end $$;
revoke execute on function public.ai_kpis(text) from public, anon;
grant execute on function public.ai_kpis(text) to authenticated;

-- ---------- Trợ lý AI: thêm doanh thu thực thu theo tháng, sửa ghi chú cách tính ----------
do $$ declare d text; n text; begin
  d := pg_get_functiondef('public.ai_revenue(date, date, text)'::regprocedure);
  n := replace(d, '''note'', ''invoiced = tổng hoá đơn của kỳ; collected = đã thu; outstanding = còn phải thu. Hoá đơn đã huỷ không tính.'',',
    '''note'', ''DOANH THU = cash_monthly.total: tiền thực thu trong tháng (hoá đơn tính theo ngày thu, phiếu thu khách, thu khác), không gồm tiền cọc (deposit, tách riêng). monthly = hoá đơn theo kỳ: invoiced = tổng hoá đơn kỳ, collected = đã thu, outstanding = còn phải thu (tham khảo). Hạn thu ngày 3; chưa thu sau ngày 3 là công nợ quá hạn.'', '
    || '''cash_monthly'', (select coalesce(jsonb_agg(jsonb_build_object(''month'', to_char(g, ''YYYY-MM''), ''building'', b.code) || public.cash_revenue(g::date, (g + interval ''1 month'' - interval ''1 day'')::date, array[b.id]) order by g, b.code), ''[]''::jsonb) from generate_series(f, e, interval ''1 month'') g cross join public.buildings b where b.id = any(ids)),');
  if n = d then raise exception 'ai_revenue: không thấy đoạn ghi chú cần sửa'; end if;
  execute n;
end $$;

-- 128b: số thu theo tháng cho AI chỉ từ 11/2026 (trước đó chưa có dữ liệu thu trên app)
do $$ declare d text; n text; begin
  d := pg_get_functiondef('public.ai_revenue(date, date, text)'::regprocedure);
  n := replace(d, 'from generate_series(f, e, interval ''1 month'') g cross join public.buildings b where b.id = any(ids))',
                  'from generate_series(greatest(f, date ''2026-11-01''), e, interval ''1 month'') g cross join public.buildings b where b.id = any(ids))');
  n := replace(n, 'Hạn thu ngày 3; chưa thu sau ngày 3 là công nợ quá hạn.', 'Hạn thu ngày 3; chưa thu sau ngày 3 là công nợ quá hạn. App có số thu từ 11/2026; tháng trước đó chưa có dữ liệu, không phải doanh thu bằng 0.');
  if n = d then raise exception 'ai_revenue: không thấy đoạn cần sửa'; end if;
  execute n;
end $$;
