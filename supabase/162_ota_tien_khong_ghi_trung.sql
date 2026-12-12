-- Sửa SQL 161: đơn OTA đổi ngày đã cập nhật tiền ở nhánh đổi ngày, không ghi thêm dòng "OTA cập nhật tiền".
do $$
declare d text := pg_get_functiondef('public.tg_ota_bookings_stay()'::regprocedure);
  a text := 'if new.status <> ''huy'' and s.status in (''cho_xep'', ''da_xep'', ''dang_o'') and s.paid_status <> ''da_thu''';
begin
  if position(a in d) = 0 then raise exception 'Không tìm thấy đoạn cần sửa'; end if;
  execute replace(d, a, a || '
     and (new.checkin, new.checkout) is not distinct from (s.checkin, s.checkout)');
end $$;
