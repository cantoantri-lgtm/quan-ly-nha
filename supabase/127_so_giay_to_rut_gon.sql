-- 127: Bảng phòng hiện 4 số cuối giấy tờ của người ở + đã đủ ảnh chưa.
-- Cột tenants.id_number vẫn khoá đọc trực tiếp (ND 13/2023); số đầy đủ chỉ qua tenant_private (sale toà, Giám sát, Quản lý).
create or replace function public.tenant_id_tail(p_ids uuid[]) returns table(id uuid, id_tail text, has_doc boolean)
language sql stable security definer set search_path = public as $$
  select t.id, right(nullif(btrim(t.id_number), ''), 4), public.tenant_has_cccd(t.id)
    from public.tenants t
   where t.id = any(p_ids) and public.app_role() is not null and public.can_access_building(t.building_id)
$$;
revoke execute on function public.tenant_id_tail(uuid[]) from public, anon;
grant execute on function public.tenant_id_tail(uuid[]) to authenticated;
