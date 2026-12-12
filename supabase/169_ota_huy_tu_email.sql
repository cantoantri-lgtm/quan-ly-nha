-- 169: Khách huỷ trên email thì app huỷ đặt phòng luôn (anh Trí yêu cầu 12/12/2026).
-- Edge Function ota-email đọc thêm email trực tiếp của Booking.com:
--   "Booking.com - Đặt phòng đã hủy! (<số đơn>, …)" (noreply@booking.com) → huỷ;
--   "Quý vị có khách yêu cầu hủy miễn phí" (<số đơn>-…@property.booking.com) → huỷ, ghi rõ "khách xin huỷ".
-- (ezCloud "Cancelled Booking" và Trip.com "Cancellation request accepted" đã huỷ tự động từ SQL 146 / 161.)
-- Huỷ nhầm (ví dụ khách sạn từ chối yêu cầu huỷ) thì sale bấm "Khôi phục đặt phòng".

-- Trigger tạo / cập nhật đơn lưu trú: chạy cả khi chỉ gợi ý thanh toán đổi (SQL 168 bỏ sót cột này)
drop trigger if exists ota_bookings_stay on public.ota_bookings;
create trigger ota_bookings_stay after insert or update of status, checkin, checkout, total, building_id, pay_hint on public.ota_bookings
  for each row execute function public.tg_ota_bookings_stay();

create or replace function public.ota_booking_restore(p_booking uuid) returns void
language plpgsql security definer set search_path = public as $$
declare o public.ota_bookings; s public.stays; who text; d date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
begin
  select * into o from public.ota_bookings where id = p_booking for update;
  if not found then raise exception 'Không tìm thấy đặt phòng'; end if;
  if not (public.perm_level('dat_phong_ota') >= 2 or (o.building_id is not null and public.luu_tru_can_op(o.building_id))) then
    raise exception 'Bạn không có quyền khôi phục đặt phòng này';
  end if;
  if o.status <> 'huy' then raise exception 'Đặt phòng chưa huỷ'; end if;
  if o.checkout is not null and o.checkout <= d then raise exception 'Đặt phòng đã qua ngày trả phòng'; end if;
  select full_name into who from public.profiles where id = auth.uid();
  update public.ota_bookings set status = 'moi', cancelled_at = null,
    staff_cancelled_at = null, staff_cancelled_by = null, staff_cancel_reason = null,
    status_text = 'Khôi phục trên app' || coalesce(' · ' || who, '')
  where id = o.id;
  select * into s from public.stays where ota_booking_id = o.id for update;
  if s.id is not null and s.status = 'huy' then
    update public.stays set status = case when s.room_id is null then 'cho_xep' else 'da_xep' end, updated_at = now(),
      history = public.stay_log(s.history, 'Khôi phục đặt phòng')
    where id = s.id;
  end if;
end $$;
revoke execute on function public.ota_booking_restore(uuid) from public, anon;
grant execute on function public.ota_booking_restore(uuid) to authenticated;
