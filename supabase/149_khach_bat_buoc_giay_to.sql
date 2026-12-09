-- 149: khách ở trọ bắt buộc có số CCCD hoặc hộ chiếu (anh Trí chốt 09/12/2026).
-- Số điện thoại không bắt buộc: khách ở ngắn hạn không cần tạo tài khoản app.
-- Tại thời điểm chạy, 50/50 khách đã có số giấy tờ nên ràng buộc kiểm tra luôn dữ liệu cũ.
alter table public.tenants drop constraint if exists tenants_id_number_required;
alter table public.tenants add constraint tenants_id_number_required
  check (id_number is not null and btrim(id_number) <> '');
