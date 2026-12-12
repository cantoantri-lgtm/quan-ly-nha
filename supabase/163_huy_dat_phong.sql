-- Huỷ đặt phòng trên app (anh Trí chốt 12/12/2026): đơn huỷ không hiện trong danh sách chờ, lịch phòng, đặt phòng sắp đến.
--  * stay_cancel: đơn lưu trú chưa nhận phòng và chưa thu tiền. Người làm: sale / admin hỗ trợ của toà (luu_tru_can_op), Quản lý.
--    Lý do bắt buộc, ghi vào lịch sử đơn. Đơn từ OTA thì đặt phòng OTA gốc cũng chuyển Đã huỷ (ghi người huỷ, lý do).
--  * ota_booking_cancel: huỷ từ trang Đặt phòng OTA (quyền Sửa "Đặt phòng OTA" hoặc sale của toà); có đơn lưu trú thì huỷ luôn.
--  * Email OTA đến sau (đổi đơn…) không làm đặt phòng đã huỷ trên app hiện lại, không tạo lại đơn lưu trú.
--  * Đơn đã thu tiền không huỷ ở đây: báo kế toán xử lý hoàn tiền.

alter table public.ota_bookings add column if not exists staff_cancelled_at timestamptz;
alter table public.ota_bookings add column if not exists staff_cancelled_by uuid references public.profiles(id);
alter table public.ota_bookings add column if not exists staff_cancel_reason text;

create or replace function public.stay_cancel(p_stay uuid, p_reason text) returns void
language plpgsql security definer set search_path = public as $$
declare s public.stays; rs text := btrim(coalesce(p_reason, '')); who text;
begin
  select * into s from public.stays where id = p_stay for update;
  if not found then raise exception 'Không tìm thấy đơn'; end if;
  if not public.luu_tru_can_op(s.building_id) then raise exception 'Bạn không có quyền huỷ đơn ở toà này'; end if;
  if s.status not in ('cho_xep', 'da_xep') then raise exception 'Chỉ huỷ được đơn chưa nhận phòng'; end if;
  if s.paid_status = 'da_thu' then raise exception 'Đơn đã thu tiền: báo kế toán xử lý hoàn tiền trước khi huỷ'; end if;
  if char_length(rs) < 5 then raise exception 'Ghi lý do huỷ (ít nhất 5 ký tự)'; end if;
  select full_name into who from public.profiles where id = auth.uid();
  update public.stays set status = 'huy', updated_at = now(),
    history = public.stay_log(s.history, 'Huỷ đơn trên app. Lý do: ' || left(rs, 200))
  where id = s.id;
  if s.ota_booking_id is not null then
    update public.ota_bookings set status = 'huy', cancelled_at = coalesce(cancelled_at, now()),
      staff_cancelled_at = now(), staff_cancelled_by = auth.uid(), staff_cancel_reason = left(rs, 300),
      status_text = 'Huỷ trên app' || coalesce(' · ' || who, '')
    where id = s.ota_booking_id;
  end if;
end $$;

create or replace function public.ota_booking_cancel(p_booking uuid, p_reason text) returns void
language plpgsql security definer set search_path = public as $$
declare o public.ota_bookings; sid uuid; rs text := btrim(coalesce(p_reason, '')); who text;
begin
  select * into o from public.ota_bookings where id = p_booking for update;
  if not found then raise exception 'Không tìm thấy đặt phòng'; end if;
  if not (public.perm_level('dat_phong_ota') >= 2 or (o.building_id is not null and public.luu_tru_can_op(o.building_id))) then
    raise exception 'Bạn không có quyền huỷ đặt phòng này';
  end if;
  if o.status = 'huy' then raise exception 'Đặt phòng đã huỷ'; end if;
  select id into sid from public.stays where ota_booking_id = o.id;
  if sid is not null then
    if not exists (select 1 from public.stays where id = sid and status in ('cho_xep', 'da_xep', 'huy')) then
      raise exception 'Khách đã nhận phòng: không huỷ được';
    end if;
    if exists (select 1 from public.stays where id = sid and status <> 'huy') then
      -- huỷ đơn lưu trú (kiểm tra quyền toà, chưa thu tiền) và đặt phòng gốc
      if not public.luu_tru_can_op(o.building_id) and not public.is_manager() then
        raise exception 'Đơn đã vào lịch phòng của toà: sale phụ trách toà hoặc Quản lý huỷ ở mục Khách lưu trú';
      end if;
      perform public.stay_cancel(sid, rs);
      return;
    end if;
  end if;
  if char_length(rs) < 5 then raise exception 'Ghi lý do huỷ (ít nhất 5 ký tự)'; end if;
  select full_name into who from public.profiles where id = auth.uid();
  update public.ota_bookings set status = 'huy', cancelled_at = coalesce(cancelled_at, now()),
    staff_cancelled_at = now(), staff_cancelled_by = auth.uid(), staff_cancel_reason = left(rs, 300),
    status_text = 'Huỷ trên app' || coalesce(' · ' || who, '')
  where id = o.id;
end $$;
revoke execute on function public.stay_cancel(uuid, text), public.ota_booking_cancel(uuid, text) from public, anon;
grant execute on function public.stay_cancel(uuid, text), public.ota_booking_cancel(uuid, text) to authenticated;

-- đặt phòng đã huỷ trên app: email OTA đến sau không đổi trạng thái, không tạo lại đơn lưu trú
create or replace function public.tg_ota_bookings_keep_staff_cancel() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if old.staff_cancelled_at is not null and new.staff_cancelled_at is not distinct from old.staff_cancelled_at then
    new.status := 'huy';
  end if;
  return new;
end $$;
revoke execute on function public.tg_ota_bookings_keep_staff_cancel() from public, anon, authenticated;
drop trigger if exists ota_bookings_keep_staff_cancel on public.ota_bookings;
create trigger ota_bookings_keep_staff_cancel before update on public.ota_bookings
  for each row execute function public.tg_ota_bookings_keep_staff_cancel();

-- email huỷ lặp lại / đơn đã huỷ trên app: không ghi nhầm "khách đã nhận phòng"
do $$
declare d text := pg_get_functiondef('public.tg_ota_bookings_stay()'::regprocedure);
  a text := '    else
      update public.stays set history = public.stay_log(s.history, ''OTA báo huỷ nhưng khách đã nhận phòng: kiểm tra'') where id = s.id;';
begin
  if position(a in d) = 0 then raise exception 'Không tìm thấy đoạn cần sửa trong tg_ota_bookings_stay'; end if;
  execute replace(d, a, '    elsif s.status in (''dang_o'', ''da_tra'') and old.status is distinct from ''huy'' then
      update public.stays set history = public.stay_log(s.history, ''OTA báo huỷ nhưng khách đã nhận phòng: kiểm tra'') where id = s.id;');
end $$;
