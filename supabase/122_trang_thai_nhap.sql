-- 122: Giá trị enum mới cho hồ sơ nhận phòng (chạy riêng trước 123 vì Postgres không dùng được giá trị enum mới trong cùng giao dịch)
--  * contract_status 'cho_thanh_toan': hợp đồng nháp, chưa nhận đủ tiền. Không ra hoá đơn, không tính lấp đầy, không khoá phòng.
--  * cbill_kind 'nhan_phong': phiếu thu nhận phòng gộp (cọc + tiền phòng + khoản khác), 1 mã QR.
alter type public.contract_status add value if not exists 'cho_thanh_toan';
alter type public.cbill_kind add value if not exists 'nhan_phong';
