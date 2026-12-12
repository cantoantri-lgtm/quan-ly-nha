-- 167: Mỗi người chọn loại thông báo nào được đẩy lên điện thoại (anh Trí yêu cầu 12/12/2026).
-- Chỉ ảnh hưởng thông báo đẩy (SQL 165); chuông trong app vẫn nhận đủ. Mặc định bật hết.
-- Áp cho mọi máy của người đó.

-- Nhóm thông báo theo loại + đối tượng (khớp NOTIF_GROUPS trong src/lib/push.ts)
create or replace function public.notif_category(p_type text, p_entity text) returns text
language sql immutable set search_path = public as $$
  select case
    when p_entity is null and p_type = 'khac' then 'he_thong'          -- thông báo thử, không tắt được
    when p_entity in ('task', 'project') and p_type = 'giao_viec' then 'giao_viec'
    when p_entity = 'task' and p_type = 'nhac_viec' then 'nhac_viec'
    when p_entity = 'task' and p_type = 'tre_han' then 'tre_han'
    when p_entity in ('task', 'project') then 'cap_nhat_viec'
    when p_entity = 'request' then 'de_nghi'
    when p_entity = 'feedback' then 'phan_anh'
    when p_entity = 'bill' or (p_entity = 'building' and p_type in ('nhac_thu_tien', 'cap_nhat_viec')) then 'thu_tien'
    when p_entity in ('building', 'building_meter') then 'toa_nha'
    when p_entity in ('ota_booking', 'stay') then 'dat_phong'
    when p_entity = 'vat_day' then 'hoa_don_gtgt'
    when p_entity = 'ai_report' then 'bao_cao'
    else 'khac' end
$$;
grant execute on function public.notif_category(text, text) to authenticated;

create table if not exists public.push_prefs (
  user_id uuid primary key references auth.users(id) on delete cascade,
  muted text[] not null default '{}',
  updated_at timestamptz not null default now()
);
alter table public.push_prefs enable row level security;
drop policy if exists push_prefs_select on public.push_prefs;
create policy push_prefs_select on public.push_prefs for select to authenticated using (user_id = auth.uid());
grant select on public.push_prefs to authenticated;

create or replace function public.push_set_muted(p_muted text[]) returns void
language plpgsql security definer set search_path = public as $$
declare ok text[] := array['giao_viec','nhac_viec','tre_han','cap_nhat_viec','de_nghi','phan_anh','thu_tien','toa_nha','dat_phong','hoa_don_gtgt','bao_cao','khac'];
  m text[];
begin
  if auth.uid() is null then raise exception 'Cần đăng nhập'; end if;
  select coalesce(array_agg(distinct x), '{}') into m from unnest(coalesce(p_muted, '{}')) x where x = any(ok);
  insert into public.push_prefs (user_id, muted) values (auth.uid(), m)
  on conflict (user_id) do update set muted = excluded.muted, updated_at = now();
end $$;
revoke execute on function public.push_set_muted(text[]) from public, anon;
grant execute on function public.push_set_muted(text[]) to authenticated;

-- Trigger đẩy: bỏ qua nhóm người nhận đã tắt
create or replace function public.tg_notifications_push() returns trigger
language plpgsql security definer set search_path = public, extensions as $$
declare tk text;
begin
  if not exists (select 1 from public.push_subscriptions s where s.user_id = new.user_id) then return null; end if;
  if exists (select 1 from public.push_prefs p where p.user_id = new.user_id
             and public.notif_category(new.type::text, new.entity_type) = any(p.muted)) then return null; end if;
  select hook_token into tk from public.push_config where id = 1;
  perform net.http_post(
    url := 'https://nbxnupvceeyqqwrabjfc.supabase.co/functions/v1/push',
    body := jsonb_build_object('action', 'send', 'token', tk, 'id', new.id),
    headers := '{"Content-Type":"application/json"}'::jsonb,
    timeout_milliseconds := 10000);
  return null;
exception when others then
  return null;
end $$;

-- Số thông báo 30 ngày qua theo nhóm, để trang cài đặt hiện nhóm nào người này thực sự nhận
create or replace function public.push_my_categories() returns table (category text, n int)
language sql stable security definer set search_path = public as $$
  select public.notif_category(type::text, entity_type), count(*)::int
  from public.notifications where user_id = auth.uid() and created_at > now() - interval '30 days'
  group by 1
$$;
revoke execute on function public.push_my_categories() from public, anon;
grant execute on function public.push_my_categories() to authenticated;
