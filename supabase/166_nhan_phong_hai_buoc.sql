-- 166: Nhận phòng hai bước cho khách lưu trú qua ngày (anh Trí yêu cầu 12/12/2026).
-- Bước 1 "Khách nhận phòng": sale xếp phòng, chọn khách trả tiền lúc nhận phòng hay đã trả trên nền tảng, bấm Lưu.
--   Đơn sang Đang ở, phòng sang Đang cho thuê (rooms.status = dang_o).
-- Bước 2 "Hoàn tất nhận phòng": đủ giấy tờ (CCCD / hộ chiếu, ảnh, đồng ý) của từng khách VÀ đã thu tiền
--   (hoặc khách trả trên nền tảng). App tự ghi checkin_done_at khi đủ, kể cả khi tiền về qua SePay sau đó.
-- Chưa hoàn tất thì không trả phòng được.

alter table public.stays add column if not exists checkin_done_at timestamptz;
update public.stays set checkin_done_at = coalesce(checked_in_at, updated_at)
 where status in ('dang_o', 'da_tra') and checkin_done_at is null;

-- Đơn đã có giấy tờ đủ của ít nhất 1 khách và mọi khách gắn với đơn đều đủ
create or replace function public.stay_guests_ok(p_stay uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.stay_guests g where g.stay_id = p_stay)
     and not exists (select 1 from public.stay_guests g where g.stay_id = p_stay and not public.tenant_has_cccd(g.tenant_id))
$$;
revoke execute on function public.stay_guests_ok(uuid) from public, anon;
grant execute on function public.stay_guests_ok(uuid) to authenticated;

-- Tự hoàn tất nhận phòng khi đủ điều kiện (chạy cả khi tiền về qua webhook SePay)
create or replace function public.tg_stays_checkin_done() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.status = 'dang_o' and new.checkin_done_at is null
     and (new.pay_mode = 'nen_tang' or new.paid_status = 'da_thu')
     and public.stay_guests_ok(new.id) then
    new.checkin_done_at := now();
    new.history := public.stay_log(new.history, 'Hoàn tất nhận phòng (đủ giấy tờ, '
      || case when new.pay_mode = 'nen_tang' then 'khách đã trả trên nền tảng' else 'đã thu tiền' end || ')');
  end if;
  return new;
end $$;
revoke execute on function public.tg_stays_checkin_done() from public, anon, authenticated;
drop trigger if exists stays_checkin_done on public.stays;
create trigger stays_checkin_done before update on public.stays
  for each row execute function public.tg_stays_checkin_done();

-- Bước 1: khách nhận phòng
create or replace function public.stay_start_checkin(p_stay uuid, p_pay_mode text default null) returns void
language plpgsql security definer set search_path = public as $$
declare s public.stays; d date := (now() at time zone 'Asia/Ho_Chi_Minh')::date; rc text; other text;
begin
  select * into s from public.stays where id = p_stay for update;
  if not found then raise exception 'Không tìm thấy đơn'; end if;
  if not public.luu_tru_can_op(s.building_id) then raise exception 'Bạn không có quyền nhận phòng ở toà này'; end if;
  if s.status not in ('cho_xep', 'da_xep') then raise exception 'Đơn không ở trạng thái chờ nhận phòng'; end if;
  if s.room_id is null then raise exception 'Chọn phòng trước khi nhận phòng'; end if;
  if s.checkin > d then raise exception 'Chưa tới ngày nhận phòng (%)', to_char(s.checkin, 'DD/MM'); end if;
  if s.checkout <= d then raise exception 'Đơn đã quá ngày trả phòng (%)', to_char(s.checkout, 'DD/MM'); end if;
  select code into rc from public.rooms where id = s.room_id;
  select x.guest_name into other from public.stays x where x.room_id = s.room_id and x.status = 'dang_o' and x.id <> s.id limit 1;
  if other is not null then raise exception 'Phòng % đang có khách khác ở (%). Trả phòng đơn đó trước hoặc chọn phòng khác.', rc, other; end if;

  if s.source = 'truc_tiep' then
    if s.pay_mode = 'truoc' and s.paid_status <> 'da_thu' then
      raise exception 'Khách trực tiếp phải chuyển khoản đủ % đ trước khi nhận phòng', to_char(s.amount, 'FM999G999G999');
    end if;
  else
    if p_pay_mode is null or p_pay_mode not in ('tai_quay', 'nen_tang') then
      raise exception 'Chọn khách thanh toán lúc nhận phòng hay đã thanh toán trên nền tảng';
    end if;
    if p_pay_mode <> s.pay_mode then
      if s.paid_status = 'da_thu' then raise exception 'Đơn đã thu tiền, không đổi cách thanh toán được'; end if;
      s.history := public.stay_log(s.history, case when p_pay_mode = 'nen_tang' then 'Sale chọn: khách đã thanh toán trên nền tảng'
        else 'Sale chọn: khách thanh toán lúc nhận phòng' end);
      s.pay_mode := p_pay_mode;
    end if;
  end if;

  update public.stays set status = 'dang_o', pay_mode = s.pay_mode, checked_in_at = now(), checked_in_by = auth.uid(), updated_at = now(),
    history = public.stay_log(s.history, 'Khách nhận phòng ' || rc)
  where id = s.id;
  update public.rooms set status = 'dang_o' where id = s.room_id;
end $$;
revoke execute on function public.stay_start_checkin(uuid, text) from public, anon;
grant execute on function public.stay_start_checkin(uuid, text) to authenticated;

-- Bước 2 dùng lại stay_checkin: nay nhận cả đơn đang ở chưa hoàn tất (chỉ gắn giấy tờ khách).
create or replace function public.stay_checkin(p_stay uuid, p_tenants uuid[]) returns void
language plpgsql security definer set search_path = public as $$
declare s public.stays; n int;
begin
  select * into s from public.stays where id = p_stay for update;
  if not found then raise exception 'Không tìm thấy đơn'; end if;
  if not public.luu_tru_can_op(s.building_id) then raise exception 'Bạn không có quyền nhận phòng ở toà này'; end if;
  if not (s.status in ('cho_xep', 'da_xep') or (s.status = 'dang_o' and s.checkin_done_at is null)) then
    raise exception 'Đơn không ở trạng thái chờ nhận phòng';
  end if;
  if s.room_id is null then raise exception 'Xếp phòng trước khi nhận phòng'; end if;
  if s.status <> 'dang_o' and s.pay_mode = 'truoc' and s.paid_status <> 'da_thu' then
    raise exception 'Khách trực tiếp phải chuyển khoản đủ % đ trước khi nhận phòng', to_char(s.amount, 'FM999G999G999');
  end if;
  select count(*) into n from public.tenants t where t.id = any(coalesce(p_tenants, '{}')) and t.building_id = s.building_id;
  if n = 0 or n <> coalesce(array_length(p_tenants, 1), 0) then raise exception 'Cần giấy tờ của từng khách lưu trú'; end if;
  if exists (select 1 from unnest(p_tenants) x where not public.tenant_has_cccd(x)) then
    raise exception 'Mỗi khách lưu trú cần số CCCD / hộ chiếu, xác nhận đồng ý và ảnh giấy tờ';
  end if;
  insert into public.stay_guests (stay_id, tenant_id) select s.id, x from unnest(p_tenants) x on conflict do nothing;
  if s.status = 'dang_o' then
    update public.stays set guests = greatest(s.guests, n), updated_at = now(),
      history = public.stay_log(s.history, 'Bổ sung giấy tờ ' || n || ' khách')
    where id = s.id;
  else
    update public.stays set status = 'dang_o', checked_in_at = now(), checked_in_by = auth.uid(), guests = greatest(s.guests, n), updated_at = now(),
      history = public.stay_log(s.history, 'Nhận phòng, ' || n || ' khách')
    where id = s.id;
    update public.rooms set status = 'dang_o' where id = s.room_id;
  end if;
end $$;

-- Bấm nhầm nhận phòng: đưa về chờ nhận phòng (chỉ khi chưa hoàn tất, chưa thu tiền)
create or replace function public.stay_undo_checkin(p_stay uuid) returns void
language plpgsql security definer set search_path = public as $$
declare s public.stays;
begin
  select * into s from public.stays where id = p_stay for update;
  if not found then raise exception 'Không tìm thấy đơn'; end if;
  if not public.luu_tru_can_op(s.building_id) then raise exception 'Bạn không có quyền ở toà này'; end if;
  if s.status <> 'dang_o' or s.checkin_done_at is not null then raise exception 'Chỉ đưa về được đơn đang nhận phòng chưa hoàn tất'; end if;
  if s.paid_status = 'da_thu' then raise exception 'Đơn đã thu tiền'; end if;
  update public.stays set status = 'da_xep', checked_in_at = null, checked_in_by = null, updated_at = now(),
    history = public.stay_log(s.history, 'Đưa về chờ nhận phòng (bấm nhầm)')
  where id = s.id;
  if not exists (select 1 from public.stays x where x.room_id = s.room_id and x.status = 'dang_o' and x.id <> s.id) then
    update public.rooms set status = 'trong' where id = s.room_id and status = 'dang_o';
  end if;
end $$;
revoke execute on function public.stay_undo_checkin(uuid) from public, anon;
grant execute on function public.stay_undo_checkin(uuid) to authenticated;

-- Trả phòng: phải hoàn tất nhận phòng trước; xếp / đổi phòng: ghi luôn sang đặt phòng OTA gốc
do $do$
declare d text;
begin
  d := pg_get_functiondef('public.stay_checkout(uuid)'::regprocedure);
  if position('checkin_done_at' in d) = 0 then
    d := replace(d, $x$  if s.status <> 'dang_o' then raise exception 'Đơn chưa nhận phòng'; end if;$x$,
      $x$  if s.status <> 'dang_o' then raise exception 'Đơn chưa nhận phòng'; end if;
  if s.checkin_done_at is null and not (s.pay_mode in ('truoc', 'tai_quay') and s.paid_status <> 'da_thu') then
    raise exception 'Chưa hoàn tất nhận phòng: cần giấy tờ (CCCD / hộ chiếu, ảnh) của khách trước khi trả phòng';
  end if;$x$);
    if position('checkin_done_at' in d) = 0 then raise exception 'Không vá được stay_checkout'; end if;
    execute d;
  end if;

  d := pg_get_functiondef('public.stay_assign_room(uuid, uuid)'::regprocedure);
  if position('ota_bookings' in d) = 0 then
    d := replace(d, $x$  where id = s.id;
  if s.status = 'dang_o' then$x$, $x$  where id = s.id;
  if s.ota_booking_id is not null then update public.ota_bookings set room_id = p_room where id = s.ota_booking_id; end if;
  if s.status = 'dang_o' then$x$);
    if position('ota_bookings' in d) = 0 then raise exception 'Không vá được stay_assign_room'; end if;
    execute d;
  end if;
end $do$;

-- Đồng bộ phòng đã chọn ở trang Đặt phòng OTA trước đây sang đơn lưu trú (đơn chưa nhận phòng, chưa có phòng)
update public.stays s set room_id = b.room_id, status = 'da_xep', updated_at = now(),
  history = public.stay_log(s.history, 'Lấy phòng đã chọn ở trang Đặt phòng OTA')
from public.ota_bookings b, public.rooms r
where s.ota_booking_id = b.id and b.room_id is not null and s.room_id is null and s.status = 'cho_xep'
  and r.id = b.room_id and r.building_id = s.building_id;
