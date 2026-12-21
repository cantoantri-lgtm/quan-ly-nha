-- 181: Danh mục khoản thu khác và khoản chi (người dùng tự thêm), thêm khoản "Tiền thuê đêm" vào thu khác.
-- Quản lý và Kế toán (is_payer) thêm / sửa / ẩn. Nhân sự chỉ đọc.
-- Khoản hệ thống (báo cáo dựa vào tên) không đổi tên, không ẩn, không xoá được.
-- Nhóm báo cáo của khoản thu: tp = tiền phòng, dem = thuê đêm, coc = tiền cọc (không phải doanh thu), pt = thu khác.

create table if not exists public.catalog_items (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('thu_khac', 'khoan_chi')),
  name text not null check (char_length(btrim(name)) between 1 and 40),
  report_group text check (report_group is null or report_group in ('tp', 'dem', 'coc', 'pt')),
  vat_rate numeric check (vat_rate is null or vat_rate in (0, 5, 8, 10)),
  sort int not null default 100,
  is_active boolean not null default true,
  is_system boolean not null default false,
  note text check (note is null or char_length(note) <= 200),
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists catalog_items_kind_name on public.catalog_items (kind, lower(btrim(name)));

alter table public.catalog_items enable row level security;
drop policy if exists catalog_items_read on public.catalog_items;
create policy catalog_items_read on public.catalog_items for select to authenticated using (public.app_role() is not null);
revoke insert, update, delete on public.catalog_items from authenticated, anon;
grant select on public.catalog_items to authenticated;

insert into public.catalog_items (kind, name, report_group, vat_rate, sort, is_system) values
  ('thu_khac', 'Tiền phòng', 'tp', 10, 10, true),
  ('thu_khac', 'Tiền thuê đêm', 'dem', 8, 20, true),
  ('thu_khac', 'Tiền cọc', 'coc', 0, 30, true),
  ('thu_khac', 'Gửi xe vãng lai', 'pt', 8, 40, false),
  ('thu_khac', 'Giặt sấy', 'pt', 8, 50, false),
  ('thu_khac', 'Dọn phòng', 'pt', 8, 60, false),
  ('thu_khac', 'Bán phế liệu', 'pt', 8, 70, false),
  ('thu_khac', 'Làm thẻ, chìa khoá', 'pt', 8, 80, false),
  ('thu_khac', 'Đền bù hư hỏng', 'pt', 8, 90, false),
  ('thu_khac', 'Khác', 'pt', 8, 999, true),
  ('khoan_chi', 'Tiền thuê nhà', null, null, 10, true),
  ('khoan_chi', 'Điện', null, null, 20, true),
  ('khoan_chi', 'Nước', null, null, 30, true),
  ('khoan_chi', 'Wifi', null, null, 40, false),
  ('khoan_chi', 'Rác', null, null, 50, false),
  ('khoan_chi', 'Bảo trì', null, null, 60, false),
  ('khoan_chi', 'Hoa hồng môi giới', null, null, 70, false),
  ('khoan_chi', 'Hoa hồng OTA', null, null, 80, true),
  ('khoan_chi', 'Thưởng nóng', null, null, 90, false),
  ('khoan_chi', 'Hoàn cọc', null, null, 100, true),
  ('khoan_chi', 'Quản lý', null, null, 110, false),
  ('khoan_chi', 'Dọn vệ sinh', null, null, 120, false),
  ('khoan_chi', 'Lương bảo vệ', null, null, 130, false),
  ('khoan_chi', 'Quảng cáo', null, null, 140, false),
  ('khoan_chi', 'Khác', null, null, 999, true)
on conflict do nothing;

-- Nhóm báo cáo của một khoản thu khác (theo danh mục; khoản lạ ngoài danh mục tính là thu khác)
create or replace function public.income_group(p_category text) returns text
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select c.report_group from public.catalog_items c where c.kind = 'thu_khac' and lower(btrim(c.name)) = lower(btrim(coalesce(p_category, '')))),
    case btrim(coalesce(p_category, '')) when 'Tiền cọc' then 'coc' when 'Tiền phòng' then 'tp' else 'pt' end)
$$;

-- Thuế suất mặc định lấy theo danh mục
create or replace function public.income_default_rate(p_category text) returns numeric
language sql stable security definer set search_path = public as $$
  select coalesce(
    (select c.vat_rate from public.catalog_items c where c.kind = 'thu_khac' and lower(btrim(c.name)) = lower(btrim(coalesce(p_category, '')))),
    case btrim(coalesce(p_category, '')) when 'Tiền phòng' then 10 when 'Tiền cọc' then 0 else 8 end)::numeric
$$;

create or replace function public.catalog_used(p_kind text, p_name text) returns boolean
language sql stable security definer set search_path = public as $$
  select case p_kind
    when 'thu_khac' then exists (select 1 from public.building_incomes x where lower(btrim(x.category)) = lower(btrim(p_name)))
    else exists (select 1 from public.building_expenses e where lower(btrim(e.category)) = lower(btrim(p_name))) end
$$;

create or replace function public.catalog_save(p_id uuid, p_kind text, p_name text, p_group text default null,
  p_vat numeric default null, p_active boolean default true, p_note text default null) returns uuid
language plpgsql security definer set search_path = public as $$
declare x public.catalog_items; nid uuid; nm text := btrim(coalesce(p_name, ''));
  grp text := case when p_kind = 'thu_khac' then coalesce(nullif(p_group, ''), 'pt') end;
  rt numeric := case when p_kind = 'thu_khac' then coalesce(p_vat, 8) end;
begin
  if not public.is_payer() then raise exception 'Chỉ Quản lý hoặc Kế toán sửa danh mục'; end if;
  if p_kind not in ('thu_khac', 'khoan_chi') then raise exception 'Loại danh mục không hợp lệ'; end if;
  if char_length(nm) < 1 or char_length(nm) > 40 then raise exception 'Tên khoản dài 1 đến 40 ký tự'; end if;
  if grp is not null and grp not in ('tp', 'dem', 'coc', 'pt') then raise exception 'Nhóm báo cáo không hợp lệ'; end if;
  if rt is not null and rt not in (0, 5, 8, 10) then raise exception 'Thuế suất chỉ nhận 0, 5, 8 hoặc 10%%'; end if;
  if exists (select 1 from public.catalog_items c where c.kind = p_kind and lower(btrim(c.name)) = lower(nm) and c.id is distinct from p_id) then
    raise exception 'Đã có khoản "%" trong danh mục', nm;
  end if;
  if p_id is null then
    insert into public.catalog_items (kind, name, report_group, vat_rate, sort, is_active, note)
    values (p_kind, nm, grp, rt,
      coalesce((select max(c.sort) from public.catalog_items c where c.kind = p_kind and c.sort < 999), 0) + 10,
      coalesce(p_active, true), nullif(btrim(coalesce(p_note, '')), ''))
    returning id into nid;
  else
    select * into x from public.catalog_items where id = p_id for update;
    if not found then raise exception 'Không tìm thấy khoản trong danh mục'; end if;
    if x.kind <> p_kind then raise exception 'Không đổi loại danh mục được'; end if;
    if x.is_system and lower(x.name) <> lower(nm) then raise exception 'Khoản hệ thống, báo cáo dùng tên này nên không đổi tên được'; end if;
    if x.is_system and not coalesce(p_active, true) then raise exception 'Khoản hệ thống không ẩn được'; end if;
    if x.is_system and grp is distinct from x.report_group then raise exception 'Khoản hệ thống không đổi nhóm báo cáo được'; end if;
    if lower(x.name) <> lower(nm) and public.catalog_used(x.kind, x.name) then
      raise exception 'Khoản này đã có chứng từ nên không đổi tên được. Hãy ẩn khoản cũ và thêm khoản mới.';
    end if;
    if not x.is_system and grp is distinct from x.report_group and public.catalog_used(x.kind, x.name) then
      raise exception 'Khoản này đã có chứng từ nên không đổi nhóm báo cáo được. Hãy ẩn khoản cũ và thêm khoản mới.';
    end if;
    update public.catalog_items set name = nm, report_group = grp, vat_rate = rt, is_active = coalesce(p_active, true),
      note = nullif(btrim(coalesce(p_note, '')), ''), updated_at = now()
    where id = p_id returning id into nid;
  end if;
  return nid;
end $$;

create or replace function public.catalog_delete(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
declare x public.catalog_items;
begin
  if not public.is_payer() then raise exception 'Chỉ Quản lý hoặc Kế toán sửa danh mục'; end if;
  select * into x from public.catalog_items where id = p_id for update;
  if not found then raise exception 'Không tìm thấy khoản trong danh mục'; end if;
  if x.is_system then raise exception 'Khoản hệ thống không xoá được'; end if;
  if public.catalog_used(x.kind, x.name) then raise exception 'Khoản này đã có chứng từ nên không xoá được. Hãy ẩn để không chọn được nữa.'; end if;
  delete from public.catalog_items where id = p_id;
end $$;

-- Đổi thứ tự hiện trong ô chọn: đổi chỗ với khoản liền trên / liền dưới
create or replace function public.catalog_move(p_id uuid, p_up boolean) returns void
language plpgsql security definer set search_path = public as $$
declare x public.catalog_items; y public.catalog_items;
begin
  if not public.is_payer() then raise exception 'Chỉ Quản lý hoặc Kế toán sửa danh mục'; end if;
  select * into x from public.catalog_items where id = p_id for update;
  if not found then raise exception 'Không tìm thấy khoản trong danh mục'; end if;
  if p_up then
    select * into y from public.catalog_items c where c.kind = x.kind and (c.sort, c.name) < (x.sort, x.name) order by c.sort desc, c.name desc limit 1;
  else
    select * into y from public.catalog_items c where c.kind = x.kind and (c.sort, c.name) > (x.sort, x.name) order by c.sort, c.name limit 1;
  end if;
  if not found then return; end if;
  if x.sort = y.sort then
    update public.catalog_items set sort = sort + case when p_up then 1 else -1 end where id = y.id;
  else
    update public.catalog_items set sort = y.sort, updated_at = now() where id = x.id;
    update public.catalog_items set sort = x.sort, updated_at = now() where id = y.id;
  end if;
end $$;

revoke all on function public.catalog_save(uuid, text, text, text, numeric, boolean, text), public.catalog_delete(uuid), public.catalog_move(uuid, boolean),
  public.catalog_used(text, text) from public, anon;
grant execute on function public.catalog_save(uuid, text, text, text, numeric, boolean, text), public.catalog_delete(uuid), public.catalog_move(uuid, boolean)
  to authenticated;

-- Báo cáo: nhóm khoản thu khác lấy theo danh mục (Tiền thuê đêm vào cột Thuê đêm, không vào Phiếu thu)
do $$
declare f text; old text := 'case x.category when ''Tiền cọc'' then ''coc'' when ''Tiền phòng'' then ''tp'' else ''pt'' end';
  fn text;
begin
  foreach fn in array array['public.report_cashflow(date, date, text)'] loop
    f := pg_get_functiondef(fn::regprocedure);
    if position(old in f) = 0 then raise exception 'Không thấy biểu thức nhóm thu khác trong %', fn; end if;
    execute replace(f, old, 'public.income_group(x.category)');
  end loop;
  for fn in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = 'report_cashflow_detail' loop
    f := pg_get_functiondef(fn::regprocedure);
    if position(old in f) = 0 then raise exception 'Không thấy biểu thức nhóm thu khác trong %', fn; end if;
    execute replace(f, old, 'public.income_group(x.category)');
  end loop;

  for fn in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = 'cash_revenue' loop
    f := pg_get_functiondef(fn::regprocedure);
    if position('filter (where x.category <> ''Tiền cọc'')' in f) = 0 then raise exception 'cash_revenue khác mẫu'; end if;
    f := replace(f, 'filter (where x.category <> ''Tiền cọc'')', 'filter (where public.income_group(x.category) <> ''coc'')');
    f := replace(f, 'filter (where x.category = ''Tiền cọc'')', 'filter (where public.income_group(x.category) = ''coc'')');
    execute f;
  end loop;

  for fn in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = 'building_ledger' loop
    f := pg_get_functiondef(fn::regprocedure);
    old := 'select x.received_on, ''thu'', x.category, coalesce(x.note, x.category)';
    if position(old in f) = 0 then raise exception 'building_ledger khác mẫu'; end if;
    execute replace(f, old, 'select x.received_on, ''thu'', case when public.income_group(x.category) = ''dem'' then ''Thuê đêm'' else x.category end, coalesce(x.note, x.category)');
  end loop;
end $$;
