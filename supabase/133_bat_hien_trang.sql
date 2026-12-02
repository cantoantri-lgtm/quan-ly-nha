-- 133: bật điều kiện ảnh + ghi chú hiện trạng (giao diện 5 bước đã lên bản chính thức 02/12/2026)
update public.app_flags set value = 'on' where key = 'handover_required';
