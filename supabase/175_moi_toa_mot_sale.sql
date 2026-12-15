-- 175: Báo cáo theo Sale / Leader sale: mỗi toà chỉ thuộc một sale, không hiện một toà hai lần.
--  * Toà có sale (nhân viên KD không phải trưởng nhóm) phụ trách → tính cho sale đó.
--  * Toà chỉ có Leader sale được gán → Leader sale tạm phụ trách, tên ghi "(tạm phụ trách)".
--  * Toà có nhiều sale: lấy một người theo thứ tự tên.
create or replace function public.report_building_sales()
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
    coalesce(s.user_id::text, 'none'),
    case when s.user_id is null then 'Chưa gán sale' when s.is_leader then p.full_name || ' (tạm phụ trách)' else p.full_name end,
    case when s.user_id is null then 'none' else coalesce(l.lead_key, 'none') end,
    case when s.user_id is null then 'Chưa gán sale' else coalesce(l.lead_name, 'Chưa gán Leader sale') end,
    mg.k, mg.n
  from public.buildings b
  cross join mg
  left join lateral (
    select m.user_id, o.is_leader from public.building_members m
    join public.org_staff o on o.profile_id = m.user_id
    join public.departments d on d.id = o.department_id and d.code = 'KD'
    join public.profiles pr on pr.id = m.user_id and pr.is_active
    where m.building_id = b.id and not m.ho_tro
    order by o.is_leader, pr.full_name
    limit 1
  ) s on true
  left join public.profiles p on p.id = s.user_id
  left join lateral (select * from public.report_lead_of(s.user_id)) l on s.user_id is not null
  where public.app_role() is not null
$$;
