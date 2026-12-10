-- 151: quy tắc mở xuống trong báo cáo (anh Trí chốt 10/12/2026):
--   Quản lý › Leader sale › Sale › Toà nhà › Phòng trọ.
-- Quản lý = Trưởng phòng Kinh doanh trong Sơ đồ công ty (departments.code = 'KD', head_staff_id).
-- report_building_sales thêm mgr_key / mgr_name; report_cashflow_detail thêm cấp phòng (room_id, room_code).

drop function if exists public.report_building_sales();
create function public.report_building_sales()
returns table(building_id uuid, sale_key text, sale_name text, lead_key text, lead_name text, mgr_key text, mgr_name text)
language sql stable security definer set search_path = public as $$
  with mg as (
    select coalesce(h.id::text, 'none') k, coalesce(hp.full_name, h.person_name, 'Chưa gán Quản lý') n
    from (select 1) x
    left join public.departments d on d.code = 'KD'
    left join public.org_staff h on h.id = d.head_staff_id
    left join public.profiles hp on hp.id = h.profile_id
  )
  select b.id,
    coalesce(s.user_id::text, 'none'), coalesce(p.full_name, 'Chưa gán sale'),
    case when s.user_id is null then 'none' else coalesce(l.lead_key, 'none') end,
    case when s.user_id is null then 'Chưa gán sale' else coalesce(l.lead_name, 'Chưa gán Leader sale') end,
    mg.k, mg.n
  from public.buildings b
  cross join mg
  left join lateral (
    select m.user_id from public.building_members m
    join public.org_staff o on o.profile_id = m.user_id
    join public.departments d on d.id = o.department_id and d.code = 'KD'
    join public.profiles pr on pr.id = m.user_id and pr.is_active
    where m.building_id = b.id
  ) s on true
  left join public.profiles p on p.id = s.user_id
  left join lateral (select * from public.report_lead_of(s.user_id)) l on s.user_id is not null
  where public.app_role() is not null
$$;
revoke execute on function public.report_building_sales() from public, anon;
grant execute on function public.report_building_sales() to authenticated;

drop function if exists public.report_cashflow_detail(date, date);
create function public.report_cashflow_detail(p_from date, p_to date)
returns table(building_id uuid, building_name text, room_id uuid, room_code text, user_key text, user_name text,
  tien_phong numeric, phieu_thu numeric, doanh_thu_dem numeric, tien_coc numeric, chi numeric, thu numeric, rong numeric)
language plpgsql stable security definer set search_path = public as $$
declare fin boolean := public.is_payer();
begin
  if public.perm_level('bao_cao') < 1 then raise exception 'Bạn chưa được quyền xem báo cáo'; end if;
  if p_from is null or p_to is null or p_to < p_from then raise exception 'Khoảng ngày không hợp lệ'; end if;
  return query
  with f as (
    select i.building_id b, c.room_id r, i.collected_by u, 'tp' k, i.amount a
      from public.invoices i left join public.contracts c on c.id = i.contract_id
      where i.status = 'da_thu' and i.collected_at between p_from and p_to
    union all
    select cb.building_id, coalesce(cb.room_id, cp.room_id), cb.confirmed_by, case when cb.kind = 'tien_coc' then 'coc' else 'pt' end, cb.amount
      from public.customer_bills cb left join public.customer_profiles cp on cp.id = cb.customer_id
      where cb.kind not in ('nhan_phong', 'tra_phong') and cb.status = 'da_thanh_toan'
        and (cb.confirmed_at at time zone 'Asia/Ho_Chi_Minh')::date between p_from and p_to
    union all
    select x.building_id, null::uuid, x.received_by, 'pt', x.amount from public.building_incomes x where x.received_on between p_from and p_to
    union all
    select n.building_id, n.room_id, n.created_by, 'dem', n.amount from public.nightly_revenues n where n.revenue_date between p_from and p_to
    union all
    select e.building_id, null::uuid, e.created_by, 'chi', e.amount from public.building_expenses e where fin and e.spent_on between p_from and p_to
  ), v as (
    select * from f where fin or f.b is null or public.can_access_building(f.b)
  )
  select v.b, coalesce(max(bd.code || ' · ' || bd.name), 'Không gắn toà'),
    v.r, coalesce(max(rm.code), 'Không gắn phòng'),
    coalesce(v.u::text, 'none'), coalesce(max(pr.full_name), 'Chuyển khoản tự động / chưa rõ người'),
    coalesce(sum(v.a) filter (where v.k = 'tp'), 0), coalesce(sum(v.a) filter (where v.k = 'pt'), 0), coalesce(sum(v.a) filter (where v.k = 'dem'), 0),
    coalesce(sum(v.a) filter (where v.k = 'coc'), 0), coalesce(sum(v.a) filter (where v.k = 'chi'), 0),
    coalesce(sum(v.a) filter (where v.k in ('tp','pt','dem')), 0),
    coalesce(sum(v.a) filter (where v.k in ('tp','pt','dem')), 0) - coalesce(sum(v.a) filter (where v.k = 'chi'), 0)
  from v left join public.buildings bd on bd.id = v.b left join public.rooms rm on rm.id = v.r left join public.profiles pr on pr.id = v.u
  group by v.b, v.r, v.u;
end $$;
revoke execute on function public.report_cashflow_detail(date, date) from public, anon;
grant execute on function public.report_cashflow_detail(date, date) to authenticated;
