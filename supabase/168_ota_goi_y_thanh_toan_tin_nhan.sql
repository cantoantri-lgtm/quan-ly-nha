-- 168: Đọc thêm từ email OTA (anh Trí yêu cầu 12/12/2026)
--  1. Gợi ý cách thanh toán: ezCloud "ota collect" / "Payment Collect: OTA" → nền tảng thu; Booking.com
--     "Không cần thanh toán trước" → khách trả lúc nhận phòng; Trip.com "Prepay" → nền tảng thu.
--     Đơn lưu trú mới lấy gợi ý này làm cách thanh toán mặc định; sale vẫn chọn lại lúc nhận phòng.
--  2. Tin nhắn khách gửi qua Booking.com (…@guest.booking.com) và Trip.com (message-alerts@trip.com)
--     gắn vào đúng đặt phòng (ota_bookings.guest_msgs) và báo cho người có quyền Đặt phòng OTA.

alter table public.ota_bookings
  add column if not exists pay_hint text check (pay_hint in ('tai_quay', 'nen_tang')),
  add column if not exists pay_hint_text text,
  add column if not exists guest_msgs jsonb not null default '[]'::jsonb;

-- Đơn lưu trú: dùng gợi ý thanh toán từ email (tạo mới, và cập nhật khi gợi ý đổi mà đơn chưa nhận phòng, chưa thu)
do $do$
declare d text;
begin
  d := pg_get_functiondef('public.tg_ota_bookings_stay()'::regprocedure);
  if position('pay_hint' in d) = 0 then
    d := replace(d, $x$      case when src in ('agoda', 'trip') then 'nen_tang' else 'tai_quay' end, 'cho_xep', null,$x$,
                    $x$      coalesce(new.pay_hint, case when src in ('agoda', 'trip') then 'nen_tang' else 'tai_quay' end), 'cho_xep', null,$x$);
    d := replace(d, $x$  if s.room_type_id is null and tid is not null then
    update public.stays set room_type_id = tid where id = s.id;
  end if;
  return new;$x$, $x$  if s.room_type_id is null and tid is not null then
    update public.stays set room_type_id = tid where id = s.id;
  end if;
  if tg_op = 'UPDATE' and new.pay_hint is not null and new.pay_hint is distinct from old.pay_hint
     and s.status in ('cho_xep', 'da_xep') and s.paid_status = 'chua_thu' and s.pay_mode is distinct from new.pay_hint then
    update public.stays set pay_mode = new.pay_hint, updated_at = now(),
      history = public.stay_log(history, 'Email OTA: ' || case when new.pay_hint = 'nen_tang' then 'khách đã trả trên nền tảng' else 'khách trả lúc nhận phòng' end)
    where id = s.id;
  end if;
  return new;$x$);
    if position('pay_hint' in d) = 0 or position('Email OTA:' in d) = 0 then raise exception 'Không vá được tg_ota_bookings_stay'; end if;
    execute d;
  end if;
end $do$;

-- Tin nhắn mới của khách → thông báo (nhóm "Tin nhắn khách OTA")
create or replace function public.tg_ota_bookings_msg_notify() returns trigger
language plpgsql security definer set search_path = public as $$
declare u uuid; last jsonb; t text; b text;
begin
  if jsonb_array_length(coalesce(new.guest_msgs, '[]')) <= jsonb_array_length(coalesce(old.guest_msgs, '[]')) then return new; end if;
  last := new.guest_msgs -> (jsonb_array_length(new.guest_msgs) - 1);
  -- tin cũ đọc lại (quét lại email) thì không báo
  if (last ->> 'at')::timestamptz < now() - interval '2 days' then return new; end if;
  t := 'Tin nhắn khách ' || coalesce(new.ota, 'OTA');
  b := coalesce(to_char(new.checkin, 'DD/MM'), '?') || ' → ' || coalesce(to_char(new.checkout, 'DD/MM'), '?') || ': '
       || left(regexp_replace(coalesce(last ->> 'text', ''), '\s+', ' ', 'g'), 140);
  for u in select p.id from public.profiles p where p.is_active and public.perm_level_for(p.id, 'dat_phong_ota') >= 1 loop
    perform public.notify(u, 'khac', t, b, 'ota_message', new.id, 'otamsg:' || coalesce(last ->> 'gid', md5(b)) || ':' || u);
  end loop;
  return new;
end $$;
revoke execute on function public.tg_ota_bookings_msg_notify() from public, anon, authenticated;
drop trigger if exists ota_bookings_msg_notify on public.ota_bookings;
create trigger ota_bookings_msg_notify after update of guest_msgs on public.ota_bookings
  for each row execute function public.tg_ota_bookings_msg_notify();

-- Nhóm thông báo điện thoại: thêm "tin_nhan_khach"
create or replace function public.notif_category(p_type text, p_entity text) returns text
language sql immutable set search_path = public as $$
  select case
    when p_entity is null and p_type = 'khac' then 'he_thong'
    when p_entity in ('task', 'project') and p_type = 'giao_viec' then 'giao_viec'
    when p_entity = 'task' and p_type = 'nhac_viec' then 'nhac_viec'
    when p_entity = 'task' and p_type = 'tre_han' then 'tre_han'
    when p_entity in ('task', 'project') then 'cap_nhat_viec'
    when p_entity = 'request' then 'de_nghi'
    when p_entity = 'feedback' then 'phan_anh'
    when p_entity = 'bill' or (p_entity = 'building' and p_type in ('nhac_thu_tien', 'cap_nhat_viec')) then 'thu_tien'
    when p_entity in ('building', 'building_meter') then 'toa_nha'
    when p_entity = 'ota_message' then 'tin_nhan_khach'
    when p_entity in ('ota_booking', 'stay') then 'dat_phong'
    when p_entity = 'vat_day' then 'hoa_don_gtgt'
    when p_entity = 'ai_report' then 'bao_cao'
    else 'khac' end
$$;

create or replace function public.push_set_muted(p_muted text[]) returns void
language plpgsql security definer set search_path = public as $$
declare ok text[] := array['giao_viec','nhac_viec','tre_han','cap_nhat_viec','de_nghi','phan_anh','thu_tien','toa_nha','dat_phong','tin_nhan_khach','hoa_don_gtgt','bao_cao','khac'];
  m text[];
begin
  if auth.uid() is null then raise exception 'Cần đăng nhập'; end if;
  select coalesce(array_agg(distinct x), '{}') into m from unnest(coalesce(p_muted, '{}')) x where x = any(ok);
  insert into public.push_prefs (user_id, muted) values (auth.uid(), m)
  on conflict (user_id) do update set muted = excluded.muted, updated_at = now();
end $$;
