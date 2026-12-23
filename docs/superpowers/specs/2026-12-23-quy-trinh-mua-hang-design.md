# Quy trình mua hàng: đề nghị → đơn mua hàng → nghiệm thu → thanh toán

Chốt với anh Trí ngày 23/12/2026 (5 vòng hỏi đáp). Làm trên bản thử nghiệm trước.

## Mục đích

Mua vật tư có dấu vết từ lúc nhân viên xin tới lúc trả tiền nhà cung cấp. Nhân viên mua hàng có KPI "đơn hàng giao đúng
hạn ≥ 95%" (Kế hoạch tái cấu trúc), nên đơn phải có ngày hẹn giao và ngày nhận thật.

## Quy trình

1. **Đề nghị mua hàng** (`requests.kind = mua_hang`, có sẵn từ SQL 080): nhân viên lập, gắn toà hoặc dự án (hạng mục).
   Duyệt Leader → Trưởng phòng (luồng `mua_hang`, sửa được ở Luồng phê duyệt).
   **Bỏ khỏi app** bước báo giá, quy định 3 báo giá, duyệt NCC & giá (SQL 108): duyệt xong `buy_stage = da_chot`,
   hiện "Chờ đặt hàng", báo người giữ nhiệm vụ Mua hàng.
2. **Đơn mua hàng** (`requests.kind = don_mua_hang`, mới): nhân viên mua hàng lập (không ai giữ nhiệm vụ thì người đề
   nghị tự lập; Quản lý luôn làm được). Một nhà cung cấp, **một nơi giao** (một toà, hoặc một dự án + hạng mục),
   một người nhận. Gom một hay nhiều đề nghị đã duyệt **cùng nơi giao**; mỗi đề nghị chỉ thuộc một đơn còn hiệu lực.
   Dòng hàng lấy từ đề nghị (giữ `src_line_id`), sửa được; dòng khác đề nghị được đánh dấu cho người duyệt.
   Có ngày hẹn giao, địa chỉ nhận cụ thể, điều khoản thanh toán, VAT (0/5/8/10 hoặc giá đã gồm VAT), tệp đính kèm.
   Vượt tổng dự kiến của các đề nghị: chỉ cảnh báo.
3. **Duyệt đơn**: luồng mới `don_mua_hang`, mặc định `truong_phong` (trưởng phòng của người lập đơn: Phòng Đầu tư &
   Xây dựng). Trả lại thì sửa gửi lại; chưa duyệt thì rút được. Duyệt xong có trang in (logo, CONFIDENTIAL không cần)
   để lưu PDF gửi NCC. App không gửi email.
4. **Bàn giao, nghiệm thu**: người nhận (nhân viên hoặc nhà thầu phụ) ghi số lượng thực nhận từng món, kèm ảnh; nhận
   nhiều đợt được. Mỗi món có ô "ghi chú không đạt": để trống là đạt, có ghi là không đạt (không tính vào số đã nhận,
   báo nhân viên mua hàng). Chỉ người nhận hoặc Quản lý xác nhận; người lập đơn không được làm người nhận.
   Nhận đủ mọi món → đơn "Đã nhận đủ" (ghi ngày nhận để tính KPI). NCC không giao tiếp → "Đóng đơn" kèm lý do.
5. **Nhà thầu phụ**: vai trò mới `nha_thau`, chỉ Quản lý tạo tài khoản. Chỉ có mục "Nhận hàng": đơn ghi mình là người
   nhận, thấy loại vật tư, quy cách, đơn vị, số lượng, toà/dự án. **Không thấy đơn giá, thành tiền, nhà cung cấp**:
   chặn ở CSDL (`app_role()` trả null với `nha_thau`, chỉ đọc qua hàm `po_receive_*` không có cột giá).
   Không tạo được phiếu nào.
6. **Đề nghị thanh toán**: ô "Theo đơn mua hàng" (không bắt buộc) thay cho ô theo đề nghị mua hàng. Chọn đơn → điền sẵn
   NCC, tài khoản ngân hàng, MST, toà/dự án, số tiền = giá trị đã nhận đạt − đã đề nghị thanh toán. Không chặn khi
   chưa nhận (trả trước), không tách chi phí theo toà. Trang đơn hiện các lần thanh toán và số còn phải trả.
7. **Thông báo** (gọi `public.notify` từ SQL): đề nghị duyệt → nhân viên mua hàng; đơn chờ duyệt → người duyệt (có sẵn);
   đơn duyệt → người nhận; quá ngày hẹn chưa nhận đủ → nhân viên mua hàng + người nhận (hằng ngày 8:45);
   có lần nhận → người lập đơn + người đề nghị (có hàng không đạt thì tiêu đề nói rõ).

## Không làm đợt này

Kho vật tư (nhập, xuất, kiểm kê). Tự gửi email NCC. Một đề nghị tách cho nhiều đơn.

## Cách làm (đã chọn)

Đơn mua hàng là một loại đề nghị (`request_kind` thêm `don_mua_hang`) để dùng lại luồng duyệt, hàng chờ duyệt, thông
báo, tệp đính kèm, số chứng từ (DH + YYMM + 4 số). Cách khác (bảng riêng + luồng duyệt riêng) phải làm lại toàn bộ phần
duyệt nên không chọn.

CSDL (SQL 183a thêm giá trị enum, 183 phần còn lại):
- `requests`: thêm `po_receiver_id, po_deliver_on, po_address, po_terms, po_vat_rate, po_state
  (cho_giao|dang_giao|da_nhan|da_dong), po_received_on, po_close_note`.
- `purchase_lines.src_line_id`; `purchase_order_requests(order_id, request_id)`;
  `purchase_receipts`, `purchase_receipt_lines(qty, bad_note)`.
- Hàm: `po_save` (tạo / sửa đơn + dòng + liên kết trong một lần), `po_receive`, `po_close`, `po_set_receiver`,
  `po_receive_list`, `po_receive_lines`, `po_receipts`, `po_overdue_notify` (cron), `purchase_pickable` (trả đơn).
- Sửa: `tg_requests_buy_stage`, `purchase_stage_notify`, `my_approval_queue` (thêm `dat_hang`, `nhan_hang`),
  `default_flow`, `request_label`, `tg_requests_doc`, `tg_requests_project_guard`, `tg_requests_purchase_guard`,
  `can_see_request` + chính sách `requests_select_po`, `storage_path_ok` (người nhận tải ảnh), `app_role`,
  `notif_category` (`po_receive` → `de_nghi`).

Giao diện: Văn phòng → "Đơn mua hàng" (form, chi tiết, in); chi tiết đề nghị mua hàng có nút "Lập đơn mua hàng";
mục "Nhận hàng" (`/nhan-hang`, dùng chung cho nhân viên và nhà thầu phụ); Nhân sự tạo tài khoản Nhà thầu phụ
(Edge Function `quan-ly-tai-khoan` nhận vai trò `nha_thau`); đề nghị thanh toán chọn đơn.

## Kiểm thử

SQL viết trước, chạy trong khối DO tự hoàn tác (`raise exception 'KQ …'`), với 3 vai trò: Quản lý, Nhân viên (mua hàng,
người nhận), Nhà thầu phụ. Các tình huống chính:
1. Đề nghị duyệt xong → `da_chot`, báo nhân viên mua hàng.
2. `po_save` từ chối: đề nghị chưa duyệt, khác nơi giao, đã thuộc đơn khác, người nhận là người lập đơn.
3. Đơn duyệt → `po_state = cho_giao`, báo người nhận.
4. Nhà thầu phụ: không đọc được `requests`/`purchase_lines`; `po_receive_lines` không có cột giá; nhận hàng được;
   người khác (không phải người nhận) bị chặn.
5. Nhận một phần → `dang_giao`; nhận đủ → `da_nhan` + ngày nhận; dòng có ghi chú không tính vào đã nhận.
6. `purchase_pickable` trả giá trị đã nhận đạt; thanh toán tham chiếu được đơn đã duyệt, không tham chiếu được đơn chưa duyệt.
