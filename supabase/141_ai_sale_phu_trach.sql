-- 141: báo cáo AI biết sale phụ trách từng toà (building_members + đội "KD tòa nhà", như báo cáo kinh doanh biz_sales_tree).
-- ai_buildings thêm: sale, lead_sale, staff (người được gán toà, kèm bộ phận), rooms_rented (phòng có hợp đồng hiệu lực), status.
create or replace function public.ai_buildings() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform public.ai_guard();
  return (select coalesce(jsonb_agg(jsonb_build_object(
            'code', b.code, 'name', b.name, 'kind', b.kind, 'status', b.status,
            'rooms', (select count(*) from public.rooms r where r.building_id = b.id),
            'rooms_rented', (select count(distinct c.room_id) from public.contracts c where c.building_id = b.id and c.status = 'hieu_luc'),
            'sale', (select string_agg(p.full_name, ', ' order by p.full_name) from public.building_members bm
                      join public.profiles p on p.id = bm.user_id and p.is_active
                      join public.org_staff s on s.profile_id = p.id and s.team = 'KD tòa nhà' and not s.is_leader
                     where bm.building_id = b.id),
            'lead_sale', (select t.lead_name from public.biz_sales_tree() t where t.building_id = b.id limit 1),
            'staff', (select coalesce(jsonb_agg(jsonb_build_object('name', p.full_name, 'team', coalesce(s.team, 'Chưa xếp bộ phận')) order by p.full_name), '[]'::jsonb)
                       from public.building_members bm join public.profiles p on p.id = bm.user_id and p.is_active
                       left join public.org_staff s on s.profile_id = p.id
                      where bm.building_id = b.id),
            'note', 'sale = nhân viên KD tòa nhà phụ trách toà; lead_sale = trưởng nhóm. Báo cáo theo sale: cộng rooms, rooms_rented các toà của từng sale. staff gồm cả kế toán được gán toà, không tính là sale.'
          ) order by b.code), '[]'::jsonb)
          from public.buildings b);
end $$;
