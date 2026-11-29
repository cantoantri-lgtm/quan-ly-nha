-- 120: Báo cáo kinh doanh (tab trong Báo cáo AI): theo tháng/quý/năm, lọc Lead sale → Sale → Toà.
-- Chốt với anh ngày 29/11/2026:
--  * Từ T11/2026 lấy số trực tiếp trên app. Tháng cũ (T10) lấy số tổng trong sheet BÁO CÁO TỔNG của sổ thu chi (report_history),
--    số phòng cho thuê đếm từ sheet DT-LN THÁNG; tháng nào thiếu thì lấy số T11 và ghi chú.
--  * Doanh thu = hoá đơn theo kỳ + thu khác + tiền cọc thu trong tháng (TẠM tính cọc như tiền phòng).
--  * Chi phí = chi phí toà (mọi trạng thái quyết toán) + tiền thuê toà theo mức thuê hiệu lực. Lợi nhuận = doanh thu − chi phí.
--  * Lấp đầy = phòng có hợp đồng hiệu lực cuối kỳ / phòng kinh doanh (toà "Đang hoạt động").
--  * Công nợ quá hạn = hoá đơn chưa thu đã qua hạn (tính tới cuối kỳ hoặc hôm nay).
--  * Lead sale: trưởng nhóm KD tòa nhà; chưa có thì trưởng phòng Kinh doanh (cấp trên). Sale: nhân viên KD tòa nhà được gán toà.

create table if not exists public.report_history (
  building_id uuid not null references public.buildings(id) on delete cascade,
  period date not null,
  revenue numeric not null default 0,
  cost numeric not null default 0,
  rooms_rented int,
  rooms_total int,
  detail jsonb,
  note text,
  primary key (building_id, period)
);
alter table public.report_history enable row level security;
drop policy if exists rh_select on public.report_history;
create policy rh_select on public.report_history for select to authenticated using (public.app_role() is not null and public.can_access_building(building_id));
drop policy if exists rh_write on public.report_history;
create policy rh_write on public.report_history for all to authenticated using (public.is_manager()) with check (public.is_manager());

insert into public.report_history (building_id, period, revenue, cost, rooms_rented, rooms_total, detail, note)
select b.id, '2026-10-01', v.revenue, v.cost, v.rented, (select count(*) from public.rooms r where r.building_id = b.id), v.detail::jsonb,
  'Số tổng T10 trong BÁO CÁO TỔNG của sổ thu chi (chưa gồm hoa hồng, thưởng nóng); số phòng cho thuê đếm từ sheet DT-LN THÁNG.'
from (values
  ('648CMT8', 84522334, 20852411, 14, '{"thu":{"Tiền phòng":77286000,"Điện":1721000,"Nước":1795000,"Dịch vụ":1800334,"Xe":1920000},"chi":{"Điện":6085562,"Nước":1082849,"Wifi":339000,"Rác":600000,"Bảo trì":10745000,"Khác":2000000}}'),
  ('283NTB', 102607000, 89773671, 10, '{"thu":{"Tiền phòng":100310000,"Nước":1587000,"Dịch vụ":2407666,"Xe":710000},"chi":{"Tiền thuê nhà":80000000,"Điện":6085562,"Nước":1551109,"Wifi":339000,"Rác":130000,"Bảo trì":1668000}}'),
  ('89CMT8', 5430000, 61793775, 2, '{"thu":{"Tiền phòng":5430000,"Nước":90000,"Dịch vụ":125000},"chi":{"Tiền thuê nhà":60000000,"Nước":120775,"Wifi":825000,"Rác":200000,"Dọn vệ sinh":648000}}'),
  ('339LEVANSI', 61775500, 61154871, 9, '{"thu":{"Tiền phòng":58180333,"Nước":1061000,"Dịch vụ":1769167,"Xe":765000},"chi":{"Tiền thuê nhà":55000000,"Điện":1896370,"Nước":994501,"Wifi":728000,"Rác":300000,"Dọn vệ sinh":236000}}')
) as v(code, revenue, cost, rented, detail)
join public.buildings b on b.code = v.code
on conflict (building_id, period) do update set revenue = excluded.revenue, cost = excluded.cost, rooms_rented = excluded.rooms_rented,
  rooms_total = excluded.rooms_total, detail = excluded.detail, note = excluded.note;

-- Cây phụ trách: mỗi toà → sale chính → lead sale
create or replace function public.biz_sales_tree()
returns table(building_id uuid, sale_id uuid, sale_name text, lead_id uuid, lead_name text)
language sql stable security definer set search_path = public as $$
  with kd as (select d.id dept, h.profile_id head_id, coalesce(hp.full_name, h.person_name) head_name
              from public.departments d left join public.org_staff h on h.id = d.head_staff_id left join public.profiles hp on hp.id = h.profile_id
              where d.name ilike '%kinh doanh%' limit 1),
  ld as (select s.profile_id, coalesce(p.full_name, s.person_name) nm, s.team from public.org_staff s join public.profiles p on p.id = s.profile_id
         where s.is_leader and s.team = 'KD tòa nhà' and p.is_active limit 1),
  sale as (select distinct on (bm.building_id) bm.building_id, p.id, p.full_name
           from public.building_members bm join public.profiles p on p.id = bm.user_id and p.is_active
           join public.org_staff s on s.profile_id = p.id and s.team = 'KD tòa nhà' and not s.is_leader
           order by bm.building_id, p.full_name)
  select b.id, sale.id, sale.full_name,
         coalesce(ld.profile_id, kd.head_id), coalesce(ld.nm, kd.head_name, 'Chưa có Lead sale')
  from public.buildings b left join sale on sale.building_id = b.id cross join kd left join ld on true
  where public.app_role() is not null and public.can_access_building(b.id)
$$;
revoke all on function public.biz_sales_tree() from public, anon;
grant execute on function public.biz_sales_tree() to authenticated, service_role;

-- Số liệu theo tháng × toà trong khoảng [p_from, p_to] (ngày đầu tháng)
create or replace function public.biz_report(p_from date, p_to date)
returns table(month date, building_id uuid, code text, name text, active boolean,
  sale_id uuid, sale_name text, lead_id uuid, lead_name text,
  rooms_total int, rooms_rented int, revenue numeric, revenue_rent numeric, revenue_other numeric, revenue_deposit numeric,
  collected numeric, cost numeric, cost_ops numeric, cost_rent numeric, overdue numeric, overdue_n int, source text)
language sql stable security definer set search_path = public as $$
  with m as (
    select g::date m, least((g + interval '1 month' - interval '1 day')::date, (now() at time zone 'Asia/Ho_Chi_Minh')::date) ref
    from generate_series(date_trunc('month', p_from), date_trunc('month', least(p_to, (now() at time zone 'Asia/Ho_Chi_Minh')::date)), interval '1 month') g
  ),
  t as (select * from public.biz_sales_tree()),
  bs as (select b.*, (b.status = 'hoat_dong') act from public.buildings b where public.app_role() is not null and public.can_access_building(b.id)),
  live as (
    select m.m, bs.id bid,
      case when bs.act then (select count(*) from public.rooms r where r.building_id = bs.id)::int else 0 end rt,
      (select count(distinct c.room_id) from public.contracts c where c.building_id = bs.id and c.start_date <= m.ref
        and (c.status = 'hieu_luc' or (c.status = 'da_ket_thuc' and c.end_date >= m.ref)))::int rr,
      coalesce((select sum(i.amount) from public.invoices i where i.building_id = bs.id and i.period = m.m and i.status <> 'huy'), 0) rv_rent,
      coalesce((select sum(i.amount) from public.invoices i where i.building_id = bs.id and i.period = m.m and i.status = 'da_thu'), 0) rv_paid,
      coalesce((select sum(x.amount) from public.building_incomes x where x.building_id = bs.id and x.received_on >= m.m and x.received_on < (m.m + interval '1 month')), 0) rv_other,
      coalesce((select sum(cb.amount) from public.customer_bills cb where cb.building_id = bs.id and cb.kind = 'tien_coc' and cb.status = 'da_thanh_toan'
        and (cb.confirmed_at at time zone 'Asia/Ho_Chi_Minh')::date >= m.m and (cb.confirmed_at at time zone 'Asia/Ho_Chi_Minh')::date < (m.m + interval '1 month')), 0) rv_dep,
      coalesce((select sum(e.amount) from public.building_expenses e where e.building_id = bs.id and e.spent_on >= m.m and e.spent_on < (m.m + interval '1 month')), 0) c_ops,
      coalesce((select r.monthly_rent from public.building_rents r where r.building_id = bs.id and r.effective_from <= m.m order by r.effective_from desc limit 1), 0) c_rent,
      coalesce((select sum(i.amount) from public.invoices i where i.building_id = bs.id and i.status = 'chua_thu' and i.period <= m.m and i.due_date < m.ref), 0) od,
      (select count(*) from public.invoices i where i.building_id = bs.id and i.status = 'chua_thu' and i.period <= m.m and i.due_date < m.ref)::int od_n
    from m cross join bs where m.m >= date '2026-11-01'
  ),
  hist as (
    select m.m, bs.id bid,
      case when bs.act then coalesce(h.rooms_total, (select count(*) from public.rooms r where r.building_id = bs.id)::int) else 0 end rt,
      coalesce(h.rooms_rented, 0) rr, coalesce(h.revenue, 0) rv, coalesce(h.cost, 0) cs
    from m cross join bs left join public.report_history h on h.building_id = bs.id and h.period = m.m
    where m.m < date '2026-11-01'
  )
  select l.m, bs.id, bs.code, bs.name, bs.act, t.sale_id, t.sale_name, t.lead_id, t.lead_name,
    l.rt, least(l.rr, l.rt), l.rv_rent + l.rv_other + l.rv_dep, l.rv_rent, l.rv_other, l.rv_dep,
    l.rv_paid + l.rv_other + l.rv_dep, l.c_ops + l.c_rent, l.c_ops, l.c_rent, l.od, l.od_n, 'app'
  from live l join bs on bs.id = l.bid left join t on t.building_id = bs.id
  union all
  select h.m, bs.id, bs.code, bs.name, bs.act, t.sale_id, t.sale_name, t.lead_id, t.lead_name,
    h.rt, least(h.rr, h.rt), h.rv, h.rv, 0, 0, h.rv, h.cs, h.cs, 0, 0, 0, 'lich_su'
  from hist h join bs on bs.id = h.bid left join t on t.building_id = bs.id
  order by 1, 3
$$;
revoke all on function public.biz_report(date, date) from public, anon;
grant execute on function public.biz_report(date, date) to authenticated, service_role;

-- Nhận định AI theo kỳ và phạm vi lọc (scope = chuỗi mô tả bộ lọc, '' = toàn bộ)
create table if not exists public.ai_biz_reports (
  period_kind text not null check (period_kind in ('thang', 'quy', 'nam')),
  period_key text not null,
  scope text not null default '',
  content jsonb not null,
  created_by uuid default auth.uid() references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (period_kind, period_key, scope)
);
alter table public.ai_biz_reports enable row level security;
drop policy if exists aibr_select on public.ai_biz_reports;
create policy aibr_select on public.ai_biz_reports for select to authenticated using (public.app_role() is not null and public.perm_level('bao_cao_ai') >= 1);
drop policy if exists aibr_write on public.ai_biz_reports;
create policy aibr_write on public.ai_biz_reports for insert to authenticated with check (public.app_role() is not null and public.perm_level('bao_cao_ai') >= 1);
drop policy if exists aibr_update on public.ai_biz_reports;
create policy aibr_update on public.ai_biz_reports for update to authenticated using (public.app_role() is not null and public.perm_level('bao_cao_ai') >= 1);
