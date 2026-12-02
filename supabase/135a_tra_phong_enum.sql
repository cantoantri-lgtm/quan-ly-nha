-- 135a · Trả phòng: thêm loại tệp và loại khoản thu mới.
-- Giá trị enum mới phải chạy riêng trước (không dùng được trong cùng giao dịch), rồi mới chạy 135_tra_phong.sql.
alter type public.file_kind add value if not exists 'tra_phong';    -- ảnh hiện trạng lúc trả phòng + ảnh biên bản bàn giao quyết toán
alter type public.cbill_kind add value if not exists 'tra_phong';   -- phiếu thu thêm khi quyết toán trả phòng (có mã QR)
