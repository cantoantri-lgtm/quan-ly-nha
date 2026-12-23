-- 183a: giá trị enum mới cho quy trình mua hàng (chạy riêng trước 183 vì giá trị enum mới không dùng được trong cùng giao dịch)
-- don_mua_hang: Đơn mua hàng (nhân viên mua hàng lập, gom đề nghị mua hàng đã duyệt)
-- nha_thau: tài khoản Nhà thầu phụ, chỉ nhận hàng theo đơn
alter type public.request_kind add value if not exists 'don_mua_hang';
alter type public.user_role add value if not exists 'nha_thau';
