-- 146: đặt phòng OTA (Booking.com…) đọc từ email ezCloud trong hộp thư neonestly@gmail.com.
-- Google Apps Script chạy trong tài khoản Gmail đó, 5 phút một lần gửi email mới về Edge Function ota-email
-- (kèm mã kết nối). Edge Function dùng service role ghi ota_inbox (email gốc) và ota_bookings (đã đọc).
-- Quyền: chức năng "Đặt phòng OTA". Xem (1): danh sách đặt phòng. Sửa (2): gán toà / phòng, ghi chú, mã kết nối.

insert into public.perm_features (code, name, note, max_level, sort) values
  ('dat_phong_ota', 'Đặt phòng OTA', 'Xem: đặt phòng Booking.com… đọc từ email ezCloud. Sửa: gán toà, phòng, ghi chú; lấy mã kết nối Gmail.', 2, 12)
on conflict (code) do nothing;
insert into public.perm_matrix (group_code, feature, level) values
  ('pho_giam_doc', 'dat_phong_ota', 2), ('admin', 'dat_phong_ota', 2), ('leader_kd', 'dat_phong_ota', 2),
  ('nhan_vien_kd', 'dat_phong_ota', 1), ('ke_toan', 'dat_phong_ota', 1), ('truong_phong', 'dat_phong_ota', 1)
on conflict do nothing;

-- Kết nối Gmail (một dòng)
create table if not exists public.ota_connect (
  id int primary key default 1 check (id = 1),
  token text not null default encode(extensions.gen_random_bytes(24), 'hex'),
  building_id uuid references public.buildings(id) on delete set null,   -- toà mặc định cho đặt phòng mới
  last_sync timestamptz, last_count int not null default 0, last_error text
);
insert into public.ota_connect (id) values (1) on conflict do nothing;

-- Email gốc (để đọc lại khi mẫu email thay đổi)
create table if not exists public.ota_inbox (
  gmail_id text primary key,
  received_at timestamptz not null,
  sender text, subject text not null,
  body_html text, body_text text,
  booking_code text, parse_error text,
  created_at timestamptz not null default now()
);
create index if not exists ota_inbox_code on public.ota_inbox(booking_code);

create table if not exists public.ota_bookings (
  id uuid primary key default gen_random_uuid(),
  code text not null unique,                        -- mã ezCloud, vd 5026266476_OW8C40
  ota text, hotel text,
  status text not null default 'moi' check (status in ('moi', 'sua', 'huy')),
  status_text text,                                 -- chữ trên email: Chờ thanh toán, Hủy bởi khách hàng…
  guest_name text, guest_email text,
  checkin date, checkout date,
  guests int, rooms int, nights int,
  room_lines jsonb not null default '[]',           -- [{room_type, room_code, rate_plan, guest, adults, children, infants, nights:[{date, amount}]}]
  subtotal numeric, fees numeric, discount numeric, total numeric, commission numeric,
  currency text not null default 'VND',
  note text,
  booked_at timestamptz, cancelled_at timestamptz,
  last_email_at timestamptz, last_gmail_id text,
  building_id uuid references public.buildings(id) on delete set null,
  room_id uuid references public.rooms(id) on delete set null,
  staff_note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists ota_bookings_checkin on public.ota_bookings(checkin);

alter table public.ota_connect enable row level security;
alter table public.ota_inbox enable row level security;
alter table public.ota_bookings enable row level security;
revoke all on public.ota_connect, public.ota_inbox, public.ota_bookings from anon, authenticated;

drop policy if exists ota_bk_select on public.ota_bookings;
create policy ota_bk_select on public.ota_bookings for select to authenticated using (public.perm_level('dat_phong_ota') >= 1);
drop policy if exists ota_bk_update on public.ota_bookings;
create policy ota_bk_update on public.ota_bookings for update to authenticated
  using (public.perm_level('dat_phong_ota') >= 2) with check (public.perm_level('dat_phong_ota') >= 2);
grant select on public.ota_bookings to authenticated;
grant update (building_id, room_id, staff_note) on public.ota_bookings to authenticated;

-- phòng phải thuộc toà đã chọn
create or replace function public.tg_ota_bookings_guard() returns trigger
language plpgsql set search_path = public as $$
begin
  if new.room_id is not null and not exists (select 1 from public.rooms r where r.id = new.room_id and r.building_id = new.building_id) then
    raise exception 'Phòng không thuộc toà đã chọn';
  end if;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists ota_bookings_guard on public.ota_bookings;
create trigger ota_bookings_guard before insert or update on public.ota_bookings for each row execute function public.tg_ota_bookings_guard();

-- Thông báo: đặt phòng mới, đổi, huỷ → người có quyền Xem
create or replace function public.tg_ota_bookings_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare u uuid; t text; b text;
begin
  if tg_op = 'UPDATE' and new.status is not distinct from old.status
     and new.checkin is not distinct from old.checkin and new.checkout is not distinct from old.checkout then
    return new;
  end if;
  t := case new.status when 'huy' then 'Huỷ đặt phòng ' when 'sua' then 'Đổi đặt phòng ' else 'Đặt phòng mới ' end
       || coalesce(new.ota, 'OTA');
  b := coalesce(to_char(new.checkin, 'DD/MM'), '?') || ' → ' || coalesce(to_char(new.checkout, 'DD/MM'), '?')
       || coalesce(' · ' || new.nights || ' đêm', '')
       || coalesce(' · ' || (new.room_lines -> 0 ->> 'room_type'), '');
  for u in select p.id from public.profiles p where p.is_active and public.perm_level_for(p.id, 'dat_phong_ota') >= 1 loop
    perform public.notify(u, 'khac', t, b, 'ota_booking', new.id,
      'ota:' || new.code || ':' || new.status || ':' || coalesce(new.checkin::text, '') || ':' || coalesce(new.checkout::text, '') || ':' || u);
  end loop;
  return new;
end $$;
revoke execute on function public.tg_ota_bookings_notify() from public, anon, authenticated;
drop trigger if exists ota_bookings_notify on public.ota_bookings;
create trigger ota_bookings_notify after insert or update of status, checkin, checkout on public.ota_bookings
  for each row execute function public.tg_ota_bookings_notify();

-- Kết nối: mã + toà mặc định + lần đồng bộ cuối (chỉ quyền Sửa)
create or replace function public.ota_connect_info() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if public.perm_level('dat_phong_ota') < 2 then raise exception 'Bạn không có quyền xem kết nối Gmail'; end if;
  return (select jsonb_build_object('token', c.token, 'building_id', c.building_id, 'last_sync', c.last_sync,
            'last_count', c.last_count, 'last_error', c.last_error, 'emails', (select count(*) from public.ota_inbox))
          from public.ota_connect c where c.id = 1);
end $$;

create or replace function public.ota_connect_set(p_building uuid, p_new_token boolean default false) returns void
language plpgsql security definer set search_path = public as $$
begin
  if public.perm_level('dat_phong_ota') < 2 then raise exception 'Bạn không có quyền sửa kết nối Gmail'; end if;
  update public.ota_connect set building_id = p_building,
    token = case when p_new_token then encode(extensions.gen_random_bytes(24), 'hex') else token end
  where id = 1;
  -- đặt phòng chưa gán toà nhận toà mặc định
  if p_building is not null then
    update public.ota_bookings set building_id = p_building where building_id is null;
  end if;
end $$;
revoke execute on function public.ota_connect_info(), public.ota_connect_set(uuid, boolean) from public, anon;
grant execute on function public.ota_connect_info(), public.ota_connect_set(uuid, boolean) to authenticated;
