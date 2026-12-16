-- 173: Điều chỉnh hợp đồng đang hiệu lực (anh Trí yêu cầu 16/12/2026): đổi người đứng tên hợp đồng.
-- Người mới phải đang ở trong phòng (contract_occupants) và đủ CCCD / hộ chiếu. Người đứng tên cũ có thể chuyển đi luôn.
-- Quyền: như sửa hợp đồng (sale phụ trách toà, Giám sát, Quản lý: can_edit_building).

create or replace function public.contract_change_holder(p_contract uuid, p_tenant uuid, p_old_moves_out boolean default false)
returns void language plpgsql security definer set search_path = public as $$
declare c public.contracts; old_name text; new_name text; d date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
begin
  select * into c from public.contracts where id = p_contract for update;
  if not found then raise exception 'Không tìm thấy hợp đồng'; end if;
  if not public.can_edit_building(c.building_id) then raise exception 'Bạn không có quyền sửa hợp đồng ở toà này'; end if;
  if c.status <> 'hieu_luc' then raise exception 'Chỉ đổi người đứng tên khi hợp đồng đang hiệu lực'; end if;
  if p_tenant = c.tenant_id then raise exception 'Người này đang đứng tên hợp đồng'; end if;
  if not exists (select 1 from public.contract_occupants o where o.contract_id = c.id and o.tenant_id = p_tenant and o.move_out is null) then
    raise exception 'Thêm người này vào danh sách người ở trước, rồi mới đặt làm người đứng tên';
  end if;
  if not public.tenant_has_cccd(p_tenant) then
    raise exception 'Người đứng tên mới cần đủ CCCD / hộ chiếu: số, xác nhận đồng ý lưu và ảnh giấy tờ';
  end if;
  select full_name into old_name from public.tenants where id = c.tenant_id;
  select full_name into new_name from public.tenants where id = p_tenant;
  update public.contracts set tenant_id = p_tenant,
    note = left(concat_ws(E'\n', nullif(note, ''), to_char(d, 'DD/MM/YYYY') || ': đổi người đứng tên ' || coalesce(old_name, '?') || ' → ' || coalesce(new_name, '?')
      || coalesce(' (' || (select full_name from public.profiles where id = auth.uid()) || ')', '')), 2000)
  where id = c.id;
  -- người đứng tên cũ: ở lại thì vẫn là người ở cùng; chuyển đi thì ghi ngày chuyển đi hôm nay
  if p_old_moves_out then
    update public.contract_occupants set move_out = greatest(d, move_in) where contract_id = c.id and tenant_id = c.tenant_id and move_out is null;
  end if;
end $$;
revoke execute on function public.contract_change_holder(uuid, uuid, boolean) from public, anon;
grant execute on function public.contract_change_holder(uuid, uuid, boolean) to authenticated;
