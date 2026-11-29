-- 126: Bảng "Cho thuê phòng" đã lên bản chính thức (29/11/2026) → bật chốt:
-- sale không lập hợp đồng hiệu lực trực tiếp; phòng tháng chỉ Đang cho thuê khi phiếu nhận phòng đã thu đủ.
update public.app_flags set value = 'on', updated_at = now() where key = 'lease_wizard_live';
