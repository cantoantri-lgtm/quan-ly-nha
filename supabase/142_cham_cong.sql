-- 142: chấm công từ máy ZKTeco (SenseFace 2A, giao thức Push / ADMS).
-- Máy đẩy về https://<app>/iclock/... → Vercel chuyển tiếp → Edge Function cham-cong (dùng service role ghi dữ liệu).
-- Máy lạ tự hiện trong danh sách ở trạng thái "chưa duyệt"; chỉ máy được bật mới lưu lần quẹt.
-- Quyền: chức năng "Chấm công" trong bảng quyền. Xem (1): bảng chấm công mọi người. Sửa (2): máy chấm công, gán mã.
-- Ai cũng xem được lần quẹt của chính mình (mã trên máy đã gán cho tài khoản của họ).

insert into public.perm_features (code, name, note, max_level, sort) values
  ('cham_cong', 'Chấm công', 'Xem: bảng chấm công mọi người. Sửa: máy chấm công, gán mã chấm công cho nhân viên. Ai cũng xem được công của mình.', 2, 11)
on conflict (code) do nothing;
insert into public.perm_matrix (group_code, feature, level) values
  ('pho_giam_doc', 'cham_cong', 2), ('admin', 'cham_cong', 2), ('hr', 'cham_cong', 2), ('ke_toan', 'cham_cong', 1), ('truong_phong', 'cham_cong', 1)
on conflict do nothing;

create table if not exists public.attendance_devices (
  sn text primary key check (sn ~ '^[A-Za-z0-9_-]{4,40}$'),
  name text not null,
  enabled boolean not null default false,
  allowed_ip text,                                  -- để trống = mọi IP; điền IP văn phòng để chặn máy giả SN
  registry_code text not null default substr(md5(random()::text || clock_timestamp()::text), 1, 16),
  session_id integer not null default (floor(random() * 2000000000) + 1)::int,
  push_mode text check (push_mode in ('ac', 'ta')),
  push_ver text, last_seen timestamptz, last_ip text, last_path text,
  last_upload timestamptz, uploads integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists public.attendance_users (
  device_sn text not null references public.attendance_devices(sn) on delete cascade,
  pin text not null,
  device_name text,
  profile_id uuid references public.profiles(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (device_sn, pin)
);
create index if not exists attendance_users_profile on public.attendance_users(profile_id);

create table if not exists public.attendance_logs (
  id bigint generated always as identity primary key,
  device_sn text not null references public.attendance_devices(sn) on delete cascade,
  pin text not null,
  punched_at timestamptz not null,
  event integer, verify_type integer, inout integer,
  valid boolean not null default true,              -- false: máy từ chối (sai mặt, ngoài giờ…), không tính công
  created_at timestamptz not null default now(),
  unique (device_sn, pin, punched_at)
);
create index if not exists attendance_logs_time on public.attendance_logs(punched_at);

alter table public.attendance_devices enable row level security;
alter table public.attendance_users enable row level security;
alter table public.attendance_logs enable row level security;

create or replace function public.att_mine(p_sn text, p_pin text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.attendance_users u where u.device_sn = p_sn and u.pin = p_pin and u.profile_id = auth.uid())
$$;

drop policy if exists att_dev_select on public.attendance_devices;
create policy att_dev_select on public.attendance_devices for select to authenticated using (public.perm_level('cham_cong') >= 1);
drop policy if exists att_dev_update on public.attendance_devices;
create policy att_dev_update on public.attendance_devices for update to authenticated using (public.perm_level('cham_cong') >= 2) with check (public.perm_level('cham_cong') >= 2);
drop policy if exists att_dev_delete on public.attendance_devices;
create policy att_dev_delete on public.attendance_devices for delete to authenticated using (public.perm_level('cham_cong') >= 2);

drop policy if exists att_user_select on public.attendance_users;
create policy att_user_select on public.attendance_users for select to authenticated using (public.perm_level('cham_cong') >= 1 or profile_id = auth.uid());
drop policy if exists att_user_update on public.attendance_users;
create policy att_user_update on public.attendance_users for update to authenticated using (public.perm_level('cham_cong') >= 2) with check (public.perm_level('cham_cong') >= 2);
drop policy if exists att_user_insert on public.attendance_users;
create policy att_user_insert on public.attendance_users for insert to authenticated with check (public.perm_level('cham_cong') >= 2);

drop policy if exists att_log_select on public.attendance_logs;
create policy att_log_select on public.attendance_logs for select to authenticated using (public.perm_level('cham_cong') >= 1 or public.att_mine(device_sn, pin));

revoke all on public.attendance_devices, public.attendance_users, public.attendance_logs from anon;
grant select, update, delete on public.attendance_devices to authenticated;
grant select, insert, update on public.attendance_users to authenticated;
grant select on public.attendance_logs to authenticated;
-- cột người dùng được sửa trên máy chấm công
revoke update on public.attendance_devices from authenticated;
grant update (name, enabled, allowed_ip) on public.attendance_devices to authenticated;
revoke update on public.attendance_users from authenticated;
grant update (profile_id, updated_at) on public.attendance_users to authenticated;

-- Bảng chấm công theo ngày: giờ quẹt đầu, giờ quẹt cuối, số lần quẹt (chỉ lần quẹt hợp lệ, giờ Việt Nam).
-- Người có quyền xem thấy mọi người; người khác chỉ thấy mình. Mã chưa gán hiện theo "Mã <pin> trên máy".
create or replace function public.attendance_days(p_from date, p_to date)
returns table(day date, profile_id uuid, full_name text, device_sn text, pin text, first_in timestamptz, last_out timestamptz, punches integer)
language sql stable security definer set search_path = public as $$
  with lg as (
    select l.*, (l.punched_at at time zone 'Asia/Ho_Chi_Minh')::date d, u.profile_id pid, u.device_name
      from public.attendance_logs l
      left join public.attendance_users u on u.device_sn = l.device_sn and u.pin = l.pin
     where l.valid and l.punched_at >= (p_from::timestamp at time zone 'Asia/Ho_Chi_Minh')
       and l.punched_at < ((p_to + 1)::timestamp at time zone 'Asia/Ho_Chi_Minh')
       and (public.perm_level('cham_cong') >= 1 or u.profile_id = auth.uid())
  )
  select lg.d, lg.pid, coalesce(p.full_name, nullif(max(lg.device_name), ''), 'Mã ' || max(lg.pin) || ' trên máy'),
         case when lg.pid is null then lg.device_sn end, case when lg.pid is null then lg.pin end,
         min(lg.punched_at), case when count(*) > 1 then max(lg.punched_at) end, count(*)::int
    from lg left join public.profiles p on p.id = lg.pid
   group by lg.d, lg.pid, p.full_name, case when lg.pid is null then lg.device_sn end, case when lg.pid is null then lg.pin end
   order by lg.d desc, 3
$$;
revoke execute on function public.attendance_days(date, date) from public, anon;
grant execute on function public.attendance_days(date, date) to authenticated;
revoke execute on function public.att_mine(text, text) from public, anon;
grant execute on function public.att_mine(text, text) to authenticated;
