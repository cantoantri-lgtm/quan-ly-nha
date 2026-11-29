# Nhận phòng, giữ chỗ, trả phòng gộp trong bảng phòng

Ngày: 29/11/2026 · Người duyệt: anh Trí (đã duyệt hướng làm và chia 3 đợt)

## Vì sao

Sale đang phải nhập hợp đồng, khách, xe, số điện, tiền cọc ở nhiều chỗ khác nhau. Mục tiêu là sale làm trọn một việc (cho thuê, giữ chỗ, trả phòng) trong một bảng, ngay khi đổi trạng thái phòng, và tiền phải về đủ thì trạng thái mới đổi.

## Mục tiêu

1. Chọn "Đang cho thuê" (phòng thuê tháng chưa có hợp đồng) mở bảng 4 bước: Khách thuê → Hợp đồng → Xe & số điện → Phiếu thu QR.
2. Một phiếu thu, một mã QR: tiền cọc + tiền phòng (sale tự nhập) + dòng tự do. Có ô "Thu tiền phòng đến hết tháng".
3. Phòng chỉ thành "Đang cho thuê" khi đã nhận đủ tiền (SePay tự khớp hoặc sale bấm "Đã nhận", không cần ảnh). Trước đó là hồ sơ nháp: không khoá phòng, không gắn nhãn trên ô phòng.
4. Giữ chỗ: khách, phiếu cọc giữ chỗ, giữ đến ngày. Chỉ chuyển "Giữ chỗ" khi đã thu. Hết hạn báo sale, cho gia hạn. Khách vào ở thì cọc giữ chỗ trừ vào cọc hợp đồng.
5. Trả phòng: số điện cuối (ảnh) → app điền sẵn tiền phòng, điện, nước, dịch vụ, hoá đơn còn nợ (sale sửa, thêm dòng) → trừ vào cọc → khách trả phần thiếu nếu có → sale xác nhận số dư → kết thúc hợp đồng, phòng về Trống. Hoàn cọc: sale lập đề nghị thanh toán sau.
6. "Sửa thông tin thuê": hợp đồng, khách, xe, số điện. Số tiền phiếu chỉ sửa khi chưa trả. Ghi lịch sử sửa (ai, lúc nào, cũ → mới).
7. Kế toán có danh sách phiếu sale tự xác nhận để đối soát.

## Không làm

- Không tự tính tiền tháng đầu theo ngày (sale tự nhập).
- Không bắt ảnh chứng từ khi sale tự xác nhận.
- Không tự chi hoàn cọc (đi qua đề nghị thanh toán như hiện nay).
- Phòng thuê theo đêm không đi qua bảng này.

## Điều không được xảy ra

- Phòng "Đang cho thuê" hoặc "Giữ chỗ" khi chưa có tiền.
- Tiền bị đếm 2 lần trong sổ thu chi, báo cáo dòng tiền, báo cáo kinh doanh.
- Hoá đơn tự động thu trùng tháng đã thu trước.
- Webhook ngân hàng lỗi (mất giao dịch) vì xung đột phòng.
- Hợp đồng nháp lọt vào báo cáo lấp đầy, hoá đơn tháng, AI.

## Giấy tờ (giữ quy tắc hiện có)

Mỗi người ở: số + ảnh CCCD 2 mặt (hộ chiếu: số, quốc tịch, ảnh trang thông tin), xác nhận đồng ý lưu. Hợp đồng: ít nhất 1 ảnh hoặc PDF. Khách đại diện có tài khoản app (SĐT).

## Cách làm đã chọn

Hồ sơ nháp lưu thành khách thuê và hợp đồng thật, hợp đồng ở trạng thái mới `cho_thanh_toan`. Dùng lại tải ảnh CCCD, ảnh hợp đồng, xe, số điện đang có. Phương án lưu nháp riêng rồi mới tạo hợp đồng bị loại vì phải làm lại toàn bộ phần tải ảnh.

## Thiết kế dữ liệu (đợt 1)

- `contract_status` thêm `cho_thanh_toan`. `cbill_kind` thêm `nhan_phong` (đợt 2 thêm `giu_cho`, đợt 3 `tra_phong`).
- `contracts.prepaid_to date`: tháng cuối đã thu trước (ngày 1). `generate_monthly_invoices` bỏ qua tháng ≤ `prepaid_to`.
- `customer_bills.parent_id uuid`: khoản con tách ra từ phiếu nhận phòng.
- Phiếu `nhan_phong`: `lines` = `[{k:'coc'|'phong'|'khac', label, amount}]`, tổng = `amount`, có `pay_code` KH… như phiếu hiện nay nên SePay tự khớp không cần sửa.
- Khi phiếu `nhan_phong` chuyển `da_thanh_toan` (trigger):
  - Phòng đã có hợp đồng hiệu lực: không kích hoạt, ghi chú hợp đồng, báo người lập và Quản lý để hoàn tiền. Không raise lỗi (webhook không được hỏng).
  - Ngược lại: tạo khoản con `tien_coc` đã thanh toán (nếu có dòng cọc), tạo hoá đơn tháng bắt đầu đã thu (dòng phòng + khác, VAT 10% như tiền phòng), hợp đồng → `hieu_luc` + `prepaid_to` + `deposit_status = da_thu`, phòng → `dang_o` (trigger sẵn có). Huỷ các hồ sơ nháp khác của phòng (phiếu chưa trả → huỷ, hợp đồng → `da_huy`) và báo người lập.
- Phiếu cha `nhan_phong` không tính trong sổ thu chi toà, báo cáo dòng tiền (tiền đi qua khoản con + hoá đơn).
- Trigger số điện nhận phòng: hợp đồng `cho_thanh_toan` được lưu thiếu số điện, sale sửa tự do; bắt buộc đủ số + ảnh khi chuyển sang `hieu_luc`.
- Người ở cùng thêm được vào hợp đồng `cho_thanh_toan`.
- 4 hàm báo cáo đang lọc `status <> 'da_huy'` đổi thành `in ('hieu_luc','da_ket_thuc')`.
- Quyền: sale phụ trách toà, Giám sát, Quản lý (như lập hợp đồng hiện nay). Sale tự xác nhận qua `cbill_set` sẵn có.

## Giao diện (đợt 1)

- Bảng phòng: chọn "Đang cho thuê" (phòng tháng, chưa có hợp đồng hiệu lực) → mở bảng "Cho thuê phòng X" 4 bước, thanh tiến độ trên cùng. Bỏ khối nhập khách cũ trong bảng phòng.
- Trong bảng phòng có mục "Hồ sơ chờ thanh toán" (nếu có) để mở lại hồ sơ nháp.
- Bước 1 lưu khách + ảnh CCCD. Bước 2 lưu hợp đồng nháp + file. Bước 3 lưu số điện + xe, tạo tài khoản app khách đại diện. Bước 4 lập phiếu, hiện QR, nút "Đã nhận tiền" (sale), tự cập nhật khi SePay báo.
- Danh sách hợp đồng hiện nhãn "Chờ thanh toán".
- Báo cáo → tab "Đối soát" (Quản lý, Kế toán): phiếu sale tự xác nhận theo khoảng ngày.

## Đợt 2 và 3 (thiết kế chi tiết khi làm)

- Đợt 2 giữ chỗ: bảng `room_holds` (phòng, khách tên/SĐT, cọc, giữ đến, trạng thái, phiếu `giu_cho`), phòng → `giu_cho` khi phiếu trả xong; nhắc hết hạn hằng ngày (pg_cron + `notify`); gia hạn; nhận phòng từ giữ chỗ thì dòng cọc trừ phần đã giữ.
- Đợt 3 trả phòng + sửa thông tin thuê + lịch sử sửa (`lease_edits`).

## Để người làm tự quyết

Bố cục chi tiết từng bước, câu chữ, cách hiển thị QR (dùng `PayQR`), tên hàm SQL.
