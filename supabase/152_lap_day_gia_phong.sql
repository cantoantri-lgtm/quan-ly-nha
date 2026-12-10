-- 152: báo cáo lấp đầy trả thêm giá niêm yết của phòng (rooms.list_price) để nhóm phòng trống theo giá (anh Trí yêu cầu 10/12/2026).
drop function if exists public.report_occupancy_rooms(date, date);
create function public.report_occupancy_rooms(p_from date, p_to date)
returns table(building_id uuid, building_name text, room_id uuid, room_code text, floor integer, status text, room_days integer, occupied_days integer, list_price numeric)
language plpgsql stable security definer set search_path = public as $$
declare fin boolean := public.is_payer();
begin
  if public.perm_level('bao_cao') < 1 then raise exception 'Bạn chưa được quyền xem báo cáo'; end if;
  if p_from is null or p_to is null or p_to < p_from then raise exception 'Khoảng ngày không hợp lệ'; end if;
  return query
  select b.id, b.code || ' · ' || b.name, r.id, r.code, r.floor, r.status::text, (p_to - p_from + 1)::int,
    least(coalesce((select sum(greatest(0, least(coalesce(c.end_date, p_to), p_to) - greatest(c.start_date, p_from) + 1))
                    from public.contracts c where c.room_id = r.id and c.status in ('hieu_luc', 'da_ket_thuc') and c.start_date <= p_to and coalesce(c.end_date, p_to) >= p_from), 0),
          (p_to - p_from + 1))::int,
    r.list_price
  from public.buildings b join public.rooms r on r.building_id = b.id and r.rent_mode = 'thang'
  where fin or public.can_access_building(b.id)
  order by b.code, r.floor nulls last, r.code;
end $$;
revoke execute on function public.report_occupancy_rooms(date, date) from public, anon;
grant execute on function public.report_occupancy_rooms(date, date) to authenticated;
