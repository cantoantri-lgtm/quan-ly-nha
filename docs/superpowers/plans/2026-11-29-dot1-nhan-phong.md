# Đợt 1: Nhận phòng 4 bước, 1 phiếu thu 1 QR — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Sale cho thuê phòng trong một bảng 4 bước; phòng chỉ thành "Đang cho thuê" khi phiếu nhận phòng (cọc + tiền phòng + dòng khác) đã thu đủ.

**Architecture:** Hợp đồng nháp `cho_thanh_toan` dùng lại bảng khách, file, xe, số điện. Phiếu `customer_bills.kind = 'nhan_phong'` có mã KH… để SePay tự khớp. Trigger trên phiếu kích hoạt hợp đồng, tách tiền vào khoản con `tien_coc` và hoá đơn tháng đầu `da_thu`, phiếu cha không vào sổ.

**Tech Stack:** Postgres (Supabase, RLS + trigger), React + TypeScript (Vite), kiểm thử SQL bằng khối DO giả lập JWT và `raise exception 'KQ…'` (tự rollback).

**Spec:** `docs/superpowers/specs/2026-11-29-nhan-phong-giu-cho-tra-phong-design.md`

## Global Constraints

- File SQL mới `supabase/122_…`, `123_…`; không sửa file đã chạy. Thứ tự: SQL → giao diện.
- `ALTER TYPE … ADD VALUE` ở migration riêng (không dùng giá trị mới trong cùng giao dịch).
- Tiền: `parseMoney`/`vnd`; ngày: `todayVN()`; giao diện tiếng Việt, ưu tiên 390px, token màu, chọn một giá trị dùng `Combo`.
- Webhook `apply_bank_transfer` không bao giờ được lỗi vì trigger mới.
- `npm run build` qua; thử vai Quản lý và Nhân viên (sale toà).

## Review Focus

1. Phòng đã có hợp đồng hiệu lực khi tiền nháp khác về → không raise, ghi chú + báo người lập (test T2-c).
2. Tiền đếm 2 lần: phiếu cha `nhan_phong` đã thu không xuất hiện trong `report_cashflow`, `report_cashflow_detail`, `building_ledger` (test T2-d).
3. Hoá đơn tháng sau `prepaid_to` không bị tạo trùng tháng đã thu (test T2-e).
4. Hợp đồng nháp không tính lấp đầy (`report_occupancy*`, `ai_occupancy`, `ai_kpis`) (test T1-b).
5. Sửa số tiền phiếu sau khi khách đã trả bị chặn (test T2-f).

---

### Task 1: Trạng thái nháp cho hợp đồng (SQL 122 + 123 phần 1)

**Files:** Create `supabase/122_trang_thai_nhap.sql` (enum), `supabase/123_nhan_phong.sql` (phần trigger + báo cáo).

**Interfaces — Produces:** `contract_status` có `cho_thanh_toan`; `cbill_kind` có `nhan_phong`; `contracts.prepaid_to date`; `customer_bills.parent_id uuid references customer_bills(id) on delete cascade`.

- [ ] 122: `alter type contract_status add value 'cho_thanh_toan'`; `alter type cbill_kind add value 'nhan_phong'`.
- [ ] Test T1-a (sẽ fail trước 123): là sale toà, insert hợp đồng `cho_thanh_toan` không có số điện → thành công; update sang `hieu_luc` khi thiếu số điện → lỗi "nhập số điện đầu kỳ".
- [ ] Test T1-b: hợp đồng nháp của phòng trống không làm `report_occupancy` đếm phòng đó là đang ở.
- [ ] 123 phần 1: cột mới; `tg_contracts_elec_start` bỏ qua khi `new.status = 'cho_thanh_toan'` (sale sửa tự do), bắt buộc khi chuyển sang `hieu_luc`; `tg_occupants_guard` chấp nhận `cho_thanh_toan`; 4 hàm `<> 'da_huy'` → `in ('hieu_luc','da_ket_thuc')`; `generate_monthly_invoices` thêm `and (ct.prepaid_to is null or per > ct.prepaid_to)`.
- [ ] Chạy lại T1-a, T1-b → KQ đúng. Commit.

### Task 2: Phiếu nhận phòng và kích hoạt (SQL 123 phần 2)

**Interfaces — Produces:**
- `lease_bill_save(p_contract uuid, p_lines jsonb, p_prepaid_to date) returns jsonb {id, pay_code, amount, status}` — `p_lines` = `[{k:'coc'|'phong'|'khac', label text, amount numeric>0}]`; chỉ hợp đồng `cho_thanh_toan`; quyền `can_edit_building`; tạo/cập nhật phiếu `nhan_phong` (`chua_thanh_toan`), lỗi nếu phiếu đã `cho_xac_nhan`/`da_thanh_toan`. Lưu `prepaid_to` (ngày 1, ≥ tháng bắt đầu) vào hợp đồng.
- Trigger `cbills_lease_paid` (after update on customer_bills, kind `nhan_phong`, → `da_thanh_toan`).
- Xác nhận tay dùng `cbill_set(id,'xac_nhan')` sẵn có.

- [ ] Test T2-a: lập phiếu cọc 5tr + phòng 4tr → amount 9tr, pay_code `KH…`.
- [ ] Test T2-b: `cbill_set xac_nhan` → hợp đồng `hieu_luc`, `deposit_status da_thu`, phòng `dang_o`, có khoản con `tien_coc` 5tr `da_thanh_toan` `parent_id` = phiếu, có hoá đơn kỳ tháng bắt đầu 4tr `da_thu`.
- [ ] Test T2-c: phòng đã có hợp đồng hiệu lực khác → xác nhận phiếu vẫn thành công, hợp đồng nháp giữ `cho_thanh_toan`, `note` có "Phòng đã cho thuê", có thông báo cho người lập.
- [ ] Test T2-d: sau T2-b, `report_cashflow` của toà trong ngày = 9tr (không 18tr).
- [ ] Test T2-e: `prepaid_to` = tháng sau → `generate_monthly_invoices(tháng sau)` không tạo hoá đơn cho hợp đồng.
- [ ] Test T2-f: `lease_bill_save` sau khi đã thu → lỗi.
- [ ] Viết `lease_bill_save`, trigger kích hoạt (huỷ nháp khác của phòng + phiếu chưa trả của chúng, báo người lập), loại `kind = 'nhan_phong'` khỏi `report_cashflow`, `report_cashflow_detail`, `building_ledger`.
- [ ] Chạy T2-a…f → đúng. Áp dụng migration. Commit.

### Task 3: Bảng "Cho thuê phòng" 4 bước (giao diện)

**Files:** Create `src/components/LeaseWizard.tsx`, `src/lease.css`. Modify `src/pages/BuildingDetail.tsx` (bỏ khối nhập khách/hợp đồng cũ trong `RoomSheet`, mở `LeaseWizard` khi chọn "Đang cho thuê" cho phòng tháng chưa có hợp đồng hiệu lực; mục "Hồ sơ chờ thanh toán"), `src/pages/Contracts.tsx` (nhãn `cho_thanh_toan` = "Chờ thanh toán").

**Interfaces — Consumes:** `lease_bill_save`, `cbill_set`, `uploadFile`, `ElecStartField`/`elecStartError`/`elecStartColumns`, `VehiclesPanel`, `PayQR`, `callAccountFn('create_customer')`, `customer_assign_room`, bảng `customer_pay_account` cho QR.
**Produces:** `<LeaseWizard room building contractId? onClose onDone />`.

- [ ] Bước 1 Khách: danh sách người ở (giữ nguyên kiểm tra hiện có: họ tên, giấy tờ, ảnh, đồng ý lưu, đại diện, số người tối đa) → lưu `tenants` + ảnh. 
- [ ] Bước 2 Hợp đồng: từ ngày, đến ngày, giá thuê, tiền cọc, file hợp đồng bắt buộc → insert/update hợp đồng `cho_thanh_toan` + người ở cùng + file.
- [ ] Bước 3 Xe & số điện: `ElecStartField` (bắt buộc với phòng tháng) → update hợp đồng; `VehiclesPanel`; tài khoản app khách đại diện (tuỳ chọn, mặc định bật).
- [ ] Bước 4 Phiếu thu: dòng cọc (= tiền cọc HĐ), dòng tiền phòng (sale nhập), "Thu đến hết tháng" (`Combo` tháng bắt đầu … +11), dòng tự do thêm/xoá → `lease_bill_save` → `PayQR` + "Đã nhận tiền" (`cbill_set`) + tự kiểm tra trạng thái 5 giây/lần khi mở. Đủ tiền → báo "Phòng đã chuyển Đang cho thuê", đóng.
- [ ] Mở lại hồ sơ nháp: nạp khách/hợp đồng/phiếu sẵn có, nhảy tới bước còn thiếu; nút "Huỷ hồ sơ" (hợp đồng → `da_huy`, phiếu chưa trả → `huy`).
- [ ] `npm run build` qua; chụp 390px và 1280px (sáng/tối) trong harness. Commit.

### Task 4: Đối soát cho Kế toán

**Files:** Modify `src/pages/Reports.tsx` (tab "Đối soát", chỉ `isManager || isAccountant`). 
- [ ] Bảng phiếu `customer_bills` `da_thanh_toan` có `confirmed_by is not null` (sale bấm tay) trong khoảng ngày: ngày, toà, phòng, loại, số tiền, mã, người xác nhận. RLS hiện có cho phép Quản lý/Kế toán đọc — kiểm tra bằng truy vấn vai Kế toán.
- [ ] Build, commit, deploy bản thử nghiệm, báo anh Trí.
