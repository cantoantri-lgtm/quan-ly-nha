import { friendlyError, supabase } from "./supabase";

/* Thông báo đẩy lên điện thoại (SQL 165, edge function "push", public/sw.js).
   Android: Chrome. iPhone: iOS 16.4 trở lên, phải mở app từ Màn hình chính (Chia sẻ › Thêm vào MH chính). */
const FN = "https://nbxnupvceeyqqwrabjfc.supabase.co/functions/v1/push";

export const pushSupported = () => typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
export const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
export const isStandalone = () => window.matchMedia("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

export function registerSW() {
  if (!("serviceWorker" in navigator)) return;
  window.addEventListener("load", () => { void navigator.serviceWorker.register("/sw.js").catch(() => undefined); });
}

function b64ToBytes(b64: string) {
  const pad = "=".repeat((4 - (b64.length % 4)) % 4);
  const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
const toB64 = (buf: ArrayBuffer | null) => (buf ? btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : "");

async function reg() {
  return (await navigator.serviceWorker.getRegistration("/")) ?? (await navigator.serviceWorker.register("/sw.js"));
}

/** Máy này đang nhận thông báo đẩy chưa */
export async function currentPush(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  const r = await navigator.serviceWorker.getRegistration("/");
  return (await r?.pushManager.getSubscription()) ?? null;
}

export async function enablePush(): Promise<void> {
  if (!pushSupported()) throw new Error(isIOS() && !isStandalone() ? "Trên iPhone, thêm app vào Màn hình chính rồi mở từ đó để bật thông báo." : "Trình duyệt này không hỗ trợ thông báo đẩy.");
  const perm = await Notification.requestPermission();
  if (perm !== "granted") throw new Error("Chưa cho phép thông báo. Vào cài đặt trình duyệt / điện thoại để cho phép, rồi bấm lại.");
  let key = (await supabase.rpc("push_public_key")).data as string | null;
  if (!key) key = ((await (await fetch(FN, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "key" }) })).json()) as { key?: string }).key ?? null;
  if (!key) throw new Error("Chưa lấy được khoá thông báo, thử lại sau.");
  const r = await reg();
  await navigator.serviceWorker.ready;
  const sub = (await r.pushManager.getSubscription()) ?? (await r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(key) }));
  const device = `${isIOS() ? "iPhone/iPad" : /android/i.test(navigator.userAgent) ? "Android" : "Máy tính"} · ${navigator.userAgent.slice(0, 120)}`;
  const { error } = await supabase.rpc("push_subscribe", { p_endpoint: sub.endpoint, p_p256dh: toB64(sub.getKey("p256dh")), p_auth: toB64(sub.getKey("auth")), p_device: device });
  if (error) throw new Error(friendlyError(error));
}

export async function disablePush(): Promise<void> {
  const sub = await currentPush();
  if (!sub) return;
  await supabase.rpc("push_unsubscribe", { p_endpoint: sub.endpoint });
  await sub.unsubscribe().catch(() => undefined);
}

/** Nhóm thông báo người dùng chọn tắt / bật trên điện thoại (khớp notif_category trong SQL 167) */
export type NotifGroup = { key: string; label: string; hint: string; staff: boolean; customer: boolean };
export const NOTIF_GROUPS: NotifGroup[] = [
  { key: "giao_viec", label: "Được giao việc", hint: "Việc mới, phụ trách dự án", staff: true, customer: false },
  { key: "nhac_viec", label: "Nhắc hạn việc", hint: "Hạn hôm nay, hạn ngày mai", staff: true, customer: false },
  { key: "tre_han", label: "Việc trễ hạn", hint: "Nhắc mỗi ngày khi việc quá hạn", staff: true, customer: false },
  { key: "cap_nhat_viec", label: "Cập nhật tiến độ việc", hint: "Báo tiến độ, báo vướng, xin gia hạn", staff: true, customer: false },
  { key: "de_nghi", label: "Đề nghị cần duyệt", hint: "Đề nghị mới, trả lại, rút lại", staff: true, customer: false },
  { key: "phan_anh", label: "Phản ánh, tin nhắn", hint: "Phản ánh của khách, tin nhắn website", staff: true, customer: true },
  { key: "thu_tien", label: "Thu tiền, hoá đơn", hint: "Phòng chưa đóng tiền, đã nhận tiền, phiếu thu sửa", staff: true, customer: true },
  { key: "toa_nha", label: "Việc của toà", hint: "Ghi đồng hồ điện nước, tiền mặt cần nộp, hồ sơ phòng", staff: true, customer: false },
  { key: "dat_phong", label: "Đặt phòng OTA", hint: "Đặt mới, đổi, huỷ từ Booking.com, Trip.com", staff: true, customer: false },
  { key: "tin_nhan_khach", label: "Tin nhắn khách OTA", hint: "Khách nhắn qua Booking.com, Trip.com", staff: true, customer: false },
  { key: "hoa_don_gtgt", label: "Hoá đơn GTGT hằng ngày", hint: "Danh sách cần xuất hoá đơn hôm nay", staff: true, customer: false },
  { key: "bao_cao", label: "Báo cáo AI", hint: "Báo cáo tuần", staff: true, customer: false },
  { key: "khac", label: "Thông báo khác", hint: "Các thông báo còn lại", staff: true, customer: true },
];
