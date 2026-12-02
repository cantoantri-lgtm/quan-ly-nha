-- 130: Hiện trạng phòng lúc nhận phòng (ảnh + ghi chú hiện trạng, nội thất), khách xem bằng tài khoản của họ.
-- Bắt buộc trước khi lập phiếu nhận phòng (ít nhất 3 ảnh + ghi chú). Ảnh tự gỡ khi tất toán cọc
-- (đánh dấu đã hoàn cọc, hoặc hợp đồng kết thúc mà không có cọc, hoặc hồ sơ chờ thanh toán bị huỷ); giữ lại phần chữ.
-- (130a: alter type file_kind add value 'hien_trang' chạy riêng trước.)

alter table public.contracts add column if not exists handover_note text;
alter table public.contracts add column if not exists handover_at timestamptz;
comment on column public.contracts.handover_note is 'Ghi chú hiện trạng phòng và nội thất lúc nhận phòng (giữ lại sau khi xoá ảnh)';

-- Đường dẫn: hien-trang/<contract_id>/<uuid>.jpg
alter table public.files drop constraint if exists files_path_kind;
alter table public.files add constraint files_path_kind check (path like (case kind
  when 'cccd' then 'cccd/' when 'hop_dong' then 'hop-dong/' when 'anh_phong' then 'anh-phong/' when 'anh_loai_phong' then 'anh-phong/'
  when 'anh_toa' then 'anh-toa/' when 'hien_trang' then 'hien-trang/' else 'de-nghi/' end) || '%');

-- Ghi dòng tệp: toà lấy theo hợp đồng
do $$ declare d text; n text; begin
  d := pg_get_functiondef('public.tg_files_before()'::regprocedure);
  n := replace(d, 'elsif new.kind = ''anh_toa'' then',
    'elsif new.kind = ''hien_trang'' then select building_id into b from public.contracts where id = new.contract_id; '
    || 'if owner is distinct from new.contract_id then raise exception ''Đường dẫn tệp không khớp hợp đồng''; end if; new.building_id := b; return new; '
    || 'elsif new.kind = ''anh_toa'' then');
  if n = d then raise exception 'tg_files_before: không thấy đoạn cần sửa'; end if;
  execute n;
end $$;

-- Quyền đọc/ghi ảnh hiện trạng: nhân sự theo toà; khách đứng tên hoặc người ở cùng hợp đồng được xem
do $$ declare d text; n text; begin
  d := pg_get_functiondef('public.storage_path_ok(text, boolean)'::regprocedure);
  n := replace(d, 'if not p_write and parts[1] in (''anh-toa'', ''anh-phong'') and public.is_active_user() then return true; end if;',
    'if parts[1] = ''hien-trang'' then return public.is_active_user() and exists (select 1 from public.contracts c where c.id = o and ('
    || '(public.app_role() is not null and case when p_write then (public.can_manage_building(c.building_id) or public.can_edit_building(c.building_id)) else public.can_access_building(c.building_id) end) '
    || 'or (not p_write and exists (select 1 from public.customer_profiles cp where cp.id = auth.uid() and cp.tenant_id is not null and (cp.tenant_id = c.tenant_id '
    || 'or exists (select 1 from public.contract_occupants oc where oc.contract_id = c.id and oc.tenant_id = cp.tenant_id)))))); end if; '
    || 'if not p_write and parts[1] in (''anh-toa'', ''anh-phong'') and public.is_active_user() then return true; end if;');
  if n = d then raise exception 'storage_path_ok: không thấy đoạn cần sửa'; end if;
  execute n;
end $$;

-- Phiếu nhận phòng chỉ lập khi đã có hiện trạng phòng
do $$ declare d text; n text; begin
  d := pg_get_functiondef('public.lease_bill_save(uuid, jsonb, date)'::regprocedure);
  n := replace(d, 'then raise exception ''Hồ sơ chưa có ảnh hoặc file hợp đồng''; end if;',
    'then raise exception ''Hồ sơ chưa có ảnh hoặc file hợp đồng''; end if; '
    || 'if (select count(*) from public.files f where f.kind = ''hien_trang'' and f.contract_id = c.id) < 3 then raise exception ''Cần ít nhất 3 ảnh hiện trạng phòng lúc nhận phòng''; end if; '
    || 'if coalesce(btrim(c.handover_note), '''') = '''' then raise exception ''Ghi chú hiện trạng phòng và nội thất lúc nhận phòng''; end if;');
  if n = d then raise exception 'lease_bill_save: không thấy đoạn cần sửa'; end if;
  execute n;
end $$;

-- Hiện trạng lúc nhận phòng cho khách (hoặc nhân sự xem hồ sơ khách)
create or replace function public.handover_info(p_customer uuid default null)
returns table(contract_id uuid, building_id uuid, room_code text, start_date date, handover_note text, handover_at timestamptz)
language sql stable security definer set search_path = public as $$
  select c.id, c.building_id, r.code, c.start_date, c.handover_note, c.handover_at
    from public.customer_profiles cp
    join public.contracts c on c.status = 'hieu_luc' and (c.tenant_id = cp.tenant_id
         or exists (select 1 from public.contract_occupants oc where oc.contract_id = c.id and oc.tenant_id = cp.tenant_id and oc.move_out is null))
    join public.rooms r on r.id = c.room_id
   where cp.id = coalesce(p_customer, auth.uid()) and cp.tenant_id is not null
     and (cp.id = auth.uid() or (public.app_role() is not null and public.can_access_building(c.building_id)))
   order by c.start_date desc
   limit 1
$$;
revoke execute on function public.handover_info(uuid) from public, anon;
grant execute on function public.handover_info(uuid) to authenticated;

-- Gỡ ảnh hiện trạng khi tất toán cọc: chuyển dòng tệp vào hàng chờ xoá kho, giao diện lấy ra để xoá tệp
create table if not exists public.file_purge (
  path text primary key, store text not null, thumb boolean not null default false,
  contract_id uuid, building_id uuid, created_at timestamptz not null default now()
);
alter table public.file_purge enable row level security;
revoke all on public.file_purge from anon, authenticated;

create or replace function public.tg_contracts_handover_purge() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if (new.deposit_status = 'da_hoan' and old.deposit_status is distinct from 'da_hoan')
     or (new.status = 'da_ket_thuc' and old.status is distinct from 'da_ket_thuc' and coalesce(new.deposit_amount, 0) = 0)
     or (new.status = 'da_huy' and old.status is distinct from 'da_huy') then
    insert into public.file_purge (path, store, thumb, contract_id, building_id)
      select f.path, f.store, f.thumb, f.contract_id, new.building_id from public.files f where f.kind = 'hien_trang' and f.contract_id = new.id
      on conflict (path) do nothing;
    delete from public.files where kind = 'hien_trang' and contract_id = new.id;
  end if;
  return null;
end $$;
drop trigger if exists contracts_handover_purge on public.contracts;
create trigger contracts_handover_purge after update of deposit_status, status on public.contracts
  for each row execute function public.tg_contracts_handover_purge();

-- Lấy (và nhận xoá) các tệp chờ gỡ của toà mình phụ trách
create or replace function public.file_purge_take(p_limit int default 50)
returns table(path text, store text, thumb boolean)
language sql volatile security definer set search_path = public as $$
  delete from public.file_purge q
   where q.path in (select x.path from public.file_purge x
                     where public.app_role() is not null and (public.can_manage_building(x.building_id) or public.can_edit_building(x.building_id))
                     order by x.created_at limit least(greatest(p_limit, 1), 100))
  returning q.path, q.store, q.thumb
$$;
revoke execute on function public.file_purge_take(int) from public, anon;
grant execute on function public.file_purge_take(int) to authenticated;
