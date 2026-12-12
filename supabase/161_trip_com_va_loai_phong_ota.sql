-- Bộ đọc email Trip.com (anh Trí chốt 12/12/2026), đi kèm edge function ota-email v2:
--  * Đơn OTA đổi tiền / hoa hồng (vd. email Trip.com bổ sung hoa hồng cho đơn ezCloud đã tạo) thì đơn lưu trú chưa thu cập nhật theo.
--  * Leader sale nhập "Tên trên OTA" cho loại phòng: các đơn đang chờ chưa có loại phòng tự gắn loại phòng ngay.
--  * Xoá đơn sai do bộ đọc ezCloud đọc nhầm email chào mừng của Trip.com (mã 1688903465110087, không có ngày, chưa có đơn lưu trú).

do $$
declare d text := pg_get_functiondef('public.tg_ota_bookings_stay()'::regprocedure);
  a text := '  end if;
  return new;
end';
begin
  if position(a in d) = 0 then raise exception 'Không tìm thấy đoạn cần sửa trong tg_ota_bookings_stay'; end if;
  execute replace(d, a, '  end if;
  -- tiền / hoa hồng đổi mà ngày giữ nguyên (vd. email Trip.com bổ sung hoa hồng): cập nhật đơn chưa thu
  if new.status <> ''huy'' and s.status in (''cho_xep'', ''da_xep'', ''dang_o'') and s.paid_status <> ''da_thu''
     and (coalesce(new.total, s.amount), coalesce(new.commission, s.commission)) is distinct from (s.amount, s.commission) then
    update public.stays set amount = coalesce(new.total, amount), commission = coalesce(new.commission, commission), updated_at = now(),
      history = public.stay_log(history, ''OTA cập nhật tiền: '' || to_char(coalesce(new.total, amount), ''FM999G999G999'') || '' đ, hoa hồng ''
        || to_char(coalesce(new.commission, commission), ''FM999G999G999'') || '' đ'')
    where id = s.id;
  end if;
  if s.room_type_id is null and tid is not null then
    update public.stays set room_type_id = tid where id = s.id;
  end if;
  return new;
end');
end $$;

do $$
declare d text := pg_get_functiondef('public.room_type_set_night(uuid,numeric,text[])'::regprocedure);
  a text := '  where id = p_type;
end';
begin
  if position(a in d) = 0 then raise exception 'Không tìm thấy đoạn cần sửa trong room_type_set_night'; end if;
  execute replace(d, a, '  where id = p_type;
  -- đơn OTA đang chờ chưa có loại phòng: gắn theo tên trên OTA vừa nhập
  update public.stays s set room_type_id = p_type
   where s.building_id = t.building_id and s.room_type_id is null and s.status in (''cho_xep'', ''da_xep'')
     and exists (select 1 from unnest(coalesce(p_ota_names, ''{}'')) x where lower(btrim(x)) = lower(coalesce(s.ota_room_type, '''')));
end');
end $$;

delete from public.ota_bookings o
 where o.code = '1688903465110087' and o.checkin is null
   and not exists (select 1 from public.stays s where s.ota_booking_id = o.id);
