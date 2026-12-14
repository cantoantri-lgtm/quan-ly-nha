-- 172: Chức danh "Sale admin" (anh Trí yêu cầu 14/12/2026): hỗ trợ sale, không tính doanh số, không hiện trong báo cáo theo sale.
-- Gắn ở sơ đồ tổ chức: org_staff.sale_admin = true. Người giữ chức danh này:
--   * mọi toà được gán (building_members) tự bật "Admin hỗ trợ sale" (ho_tro, SQL 153): làm việc như sale ở toà đó;
--   * không bao giờ là "sale phụ trách toà" trong báo cáo (biz_sales_tree, ai_buildings, vat_invoice_report, report_building_sales).

alter table public.org_staff add column if not exists sale_admin boolean not null default false;
comment on column public.org_staff.sale_admin is 'Sale admin: hỗ trợ sale, không tính doanh số, không hiện là sale trong báo cáo';

create or replace function public.is_sale_admin(p_user uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.org_staff s where s.profile_id = p_user and s.sale_admin)
$$;
revoke execute on function public.is_sale_admin(uuid) from public, anon;
grant execute on function public.is_sale_admin(uuid) to authenticated;

-- Gán toà cho sale admin: luôn là người hỗ trợ
create or replace function public.tg_building_members_sale_admin() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if public.is_sale_admin(new.user_id) then new.ho_tro := true; end if;
  return new;
end $$;
revoke execute on function public.tg_building_members_sale_admin() from public, anon, authenticated;
drop trigger if exists building_members_sale_admin on public.building_members;
create trigger building_members_sale_admin before insert or update on public.building_members
  for each row execute function public.tg_building_members_sale_admin();

-- Đổi chức danh ở sơ đồ tổ chức: đồng bộ cờ hỗ trợ ở các toà đã gán
create or replace function public.tg_org_staff_sale_admin() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' and old.profile_id is not null and old.sale_admin
     and (old.profile_id is distinct from new.profile_id or not new.sale_admin) then
    update public.building_members set ho_tro = false where user_id = old.profile_id and not public.is_sale_admin(old.profile_id);
  end if;
  if new.profile_id is not null and new.sale_admin then
    update public.building_members set ho_tro = true where user_id = new.profile_id and not ho_tro;
  end if;
  return null;
end $$;
revoke execute on function public.tg_org_staff_sale_admin() from public, anon, authenticated;
drop trigger if exists org_staff_sale_admin on public.org_staff;
create trigger org_staff_sale_admin after insert or update of sale_admin, profile_id on public.org_staff
  for each row execute function public.tg_org_staff_sale_admin();

-- Báo cáo theo sale: bỏ sale admin và người hỗ trợ
do $do$
declare d text; f text; a text := $x$join public.org_staff s on s.profile_id = p.id and s.team = 'KD tòa nhà' and not s.is_leader$x$;
begin
  foreach f in array array['public.biz_sales_tree()', 'public.ai_buildings()', 'public.vat_invoice_report(date, date)'] loop
    d := pg_get_functiondef(f::regprocedure);
    if position('sale_admin' in d) = 0 then
      if position(a in d) = 0 then raise exception 'Không tìm thấy đoạn cần sửa trong %', f; end if;
      execute replace(d, a, a || ' and not s.sale_admin and not coalesce(bm.ho_tro, false)');
    end if;
  end loop;
end $do$;

-- Chức danh trên sơ đồ tổ chức (vị trí trống, chờ gán người)
insert into public.org_staff (department_id, team, position, status, sale_admin, sort)
select (select s.department_id from public.org_staff s where s.team = 'KD tòa nhà' and s.department_id is not null limit 1),
       'KD tòa nhà', 'Sale admin (hỗ trợ sale)', 'tuyen', true,
       coalesce((select max(sort) from public.org_staff), 0) + 1
where not exists (select 1 from public.org_staff where sale_admin);
