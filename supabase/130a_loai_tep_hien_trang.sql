-- 130a: loại tệp ảnh hiện trạng phòng (chạy riêng trước 130 vì ALTER TYPE ADD VALUE)
alter type public.file_kind add value if not exists 'hien_trang';
