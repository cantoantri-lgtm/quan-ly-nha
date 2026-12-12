-- Thông báo đẩy lên điện thoại (Web Push), anh Trí chốt 12/12/2026.
--  * Mỗi người bật "Nhận thông báo trên điện thoại này" trong trang Thông báo; trình duyệt / app trên màn hình chính đăng ký nhận đẩy.
--    iPhone: cần thêm app vào Màn hình chính (iOS 16.4 trở lên). Android: Chrome.
--  * Mỗi thông báo mới trong app (bảng notifications, gửi qua public.notify) được đẩy tới các máy người đó đã bật.
--  * Khoá VAPID do edge function "push" tự tạo lần đầu và giữ trong push_config (chỉ máy chủ đọc), không qua trình duyệt hay chat.
--    Trigger gọi edge function bằng pg_net, kèm mã nội bộ trong push_config.

create table if not exists public.push_config (
  id int primary key default 1 check (id = 1),
  vapid_public text,
  vapid_private text,
  hook_token text not null default encode(extensions.gen_random_bytes(24), 'hex'),
  created_at timestamptz not null default now()
);
insert into public.push_config (id) values (1) on conflict do nothing;
alter table public.push_config enable row level security;
revoke all on public.push_config from anon, authenticated;

create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  endpoint text not null unique check (char_length(endpoint) <= 1000),
  p256dh text not null check (char_length(p256dh) <= 200),
  auth text not null check (char_length(auth) <= 100),
  device text check (device is null or char_length(device) <= 200),
  created_at timestamptz not null default now(),
  last_ok_at timestamptz,
  fail_count int not null default 0
);
create index if not exists push_subscriptions_user on public.push_subscriptions(user_id);
alter table public.push_subscriptions enable row level security;
revoke all on public.push_subscriptions from anon, authenticated;
grant select on public.push_subscriptions to authenticated;
drop policy if exists push_sub_select on public.push_subscriptions;
create policy push_sub_select on public.push_subscriptions for select to authenticated using (user_id = (select auth.uid()));

create or replace function public.push_public_key() returns text
language sql stable security definer set search_path = public as $$
  select vapid_public from public.push_config where id = 1
$$;

create or replace function public.push_subscribe(p_endpoint text, p_p256dh text, p_auth text, p_device text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Cần đăng nhập'; end if;
  if coalesce(p_endpoint, '') !~ '^https://' then raise exception 'Đăng ký thông báo không hợp lệ'; end if;
  insert into public.push_subscriptions (user_id, endpoint, p256dh, auth, device)
  values (auth.uid(), p_endpoint, p_p256dh, p_auth, left(p_device, 200))
  on conflict (endpoint) do update set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth,
    device = excluded.device, fail_count = 0;
end $$;

create or replace function public.push_unsubscribe(p_endpoint text) returns void
language sql security definer set search_path = public as $$
  delete from public.push_subscriptions where endpoint = p_endpoint and user_id = auth.uid()
$$;

-- gửi thử cho chính mình
create or replace function public.push_test() returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Cần đăng nhập'; end if;
  perform public.notify(auth.uid(), 'khac', 'Thử thông báo điện thoại', 'Nếu anh/chị thấy dòng này trên màn hình khoá là đã bật xong.',
    null, null, 'push-test-' || auth.uid() || '-' || extract(epoch from now())::bigint);
end $$;

revoke execute on function public.push_public_key(), public.push_subscribe(text, text, text, text), public.push_unsubscribe(text), public.push_test() from public, anon;
grant execute on function public.push_public_key(), public.push_subscribe(text, text, text, text), public.push_unsubscribe(text), public.push_test() to authenticated;

-- thông báo mới → đẩy (chỉ người có máy đã bật)
create or replace function public.tg_notifications_push() returns trigger
language plpgsql security definer set search_path = public, extensions as $$
declare tk text;
begin
  if not exists (select 1 from public.push_subscriptions s where s.user_id = new.user_id) then return null; end if;
  select hook_token into tk from public.push_config where id = 1;
  perform net.http_post(
    url := 'https://nbxnupvceeyqqwrabjfc.supabase.co/functions/v1/push',
    body := jsonb_build_object('action', 'send', 'token', tk, 'id', new.id),
    headers := '{"Content-Type":"application/json"}'::jsonb,
    timeout_milliseconds := 10000);
  return null;
exception when others then
  return null; -- không để lỗi đẩy làm hỏng việc ghi thông báo
end $$;
revoke execute on function public.tg_notifications_push() from public, anon, authenticated;
drop trigger if exists notifications_push on public.notifications;
create trigger notifications_push after insert on public.notifications
  for each row execute function public.tg_notifications_push();
