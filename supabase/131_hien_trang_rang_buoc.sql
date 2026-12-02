-- 131: ảnh hiện trạng (SQL 130) cần contract_id; ràng buộc files_shape trước đây rơi vào nhánh else (request_id).
alter table public.files drop constraint if exists files_shape;
alter table public.files add constraint files_shape check (
  case kind
    when 'cccd' then tenant_id is not null
    when 'hop_dong' then contract_id is not null
    when 'hien_trang' then contract_id is not null
    when 'anh_phong' then room_id is not null
    when 'anh_loai_phong' then room_type_id is not null
    when 'anh_toa' then building_id is not null
    else request_id is not null
  end);
