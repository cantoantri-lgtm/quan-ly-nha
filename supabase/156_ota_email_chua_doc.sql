-- Đếm email nền tảng (Agoda, Trip.com…) chưa đọc được mẫu, để biết khi nào có email mẫu mới cần viết bộ đọc.
create or replace function public.ota_connect_info() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if public.perm_level('dat_phong_ota') < 2 then raise exception 'Bạn không có quyền xem kết nối Gmail'; end if;
  return (select jsonb_build_object('token', c.token, 'building_id', c.building_id, 'last_sync', c.last_sync,
            'last_count', c.last_count, 'last_error', c.last_error, 'emails', (select count(*) from public.ota_inbox),
            'unread', (select count(*) from public.ota_inbox i where i.parse_error is not null))
          from public.ota_connect c where c.id = 1);
end $$;
