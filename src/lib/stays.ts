// Khách lưu trú qua ngày (SQL 153): đơn lưu trú, nguồn khách, trạng thái.
export type StaySource = "truc_tiep" | "booking" | "agoda" | "trip" | "khac";
export type StayStatus = "cho_xep" | "da_xep" | "dang_o" | "da_tra" | "huy";
export type PayMode = "truoc" | "tai_quay" | "nen_tang";

export type Stay = {
  id: string; building_id: string; room_id: string | null; room_type_id: string | null; ota_room_type: string | null;
  source: StaySource; ota_code: string | null; guest_name: string; guest_phone: string | null; guests: number;
  checkin: string; checkout: string; nights: number; amount: number; commission: number;
  pay_mode: PayMode; status: StayStatus; paid_status: "chua_thu" | "da_thu"; paid_at: string | null; paid_via: string | null;
  pay_code: string; note: string | null; history: { at: string; by: string; what: string }[]; created_at: string;
  ota_booking_id?: string | null; room_no?: number; checked_in_at?: string | null; checkin_done_at?: string | null; updated_at?: string;
};
export type StayRoom = { id: string; code: string; floor: number | null; room_type_id: string | null; room_type: string | null; status: string };
export type StayType = { id: string; name: string; nightly_price: number | null; ota_names: string[] };

export const SRC_LABEL: Record<StaySource, string> = { truc_tiep: "Khách trực tiếp", booking: "Booking.com", agoda: "Agoda", trip: "Trip.com", khac: "Khác" };
export const STATUS_LABEL: Record<StayStatus, string> = { cho_xep: "Chờ xếp phòng", da_xep: "Chờ nhận phòng", dang_o: "Đang ở", da_tra: "Đã trả phòng", huy: "Đã huỷ" };
export const PAY_MODE_LABEL: Record<PayMode, string> = { truoc: "Chuyển khoản trước khi nhận phòng", tai_quay: "Thu chuyển khoản khi nhận phòng", nen_tang: "Khách đã trả cho nền tảng" };

/** Đơn có khách ở đêm `day` (nhận phòng ≤ day < trả phòng) */
export const coversNight = (s: Stay, day: string) => s.checkin <= day && day < s.checkout;
export const activeStay = (s: Stay) => s.status !== "huy" && s.status !== "da_tra";

/** Khách đã vào phòng nhưng chưa hoàn tất nhận phòng (thiếu giấy tờ hoặc chưa thu tiền, SQL 166) */
export const checkinPending = (s: Pick<Stay, "status" | "checkin_done_at">) => s.status === "dang_o" && !s.checkin_done_at;
/** Cách thanh toán sale chọn khi khách OTA nhận phòng */
export const OTA_PAY_OPTS: [PayMode, string][] = [["tai_quay", "Thanh toán lúc nhận phòng (chuyển khoản)"], ["nen_tang", "Đã thanh toán trên nền tảng"]];
