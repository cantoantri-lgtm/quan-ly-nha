import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { supabase } from "./supabase";
import { useSession } from "./session";

/** Trang chi tiết của một thông báo (dùng ở trang Thông báo; edge function "push" có bảng tương tự cho điện thoại) */
export function notifPath(entityType: string | null, entityId: string | null, isCustomer: boolean): string | null {
  switch (entityType) {
    case "task": return entityId ? `/viec/${entityId}` : null;
    case "project": return entityId ? `/du-an/${entityId}` : null;
    case "request": return entityId ? `/van-phong/${entityId}` : null;
    case "po_receive": return entityId ? `/nhan-hang/${entityId}` : "/nhan-hang";   // đơn mua hàng cần nhận (SQL 183)
    case "feedback": return entityId ? `/phan-anh/${entityId}` : null;
    case "customer": return isCustomer ? "/thong-tin" : entityId ? `/khach-hang/${entityId}` : null;
    case "bill": return isCustomer ? "/thanh-toan-cua-toi" : "/thu-tien-khach";
    case "building_meter": return entityId ? `/toa/${entityId}/dien-nuoc` : null;
    case "building": return entityId ? `/toa/${entityId}` : null;
    case "vat_day": return "/hoa-don-gtgt";
    case "viewing": return "/lich-xem-phong";
    case "ota_booking": case "ota_message": return "/dat-phong-ota";
    case "ai_report": return "/bao-cao-ai";
    default: return null;
  }
}

/** Đánh dấu một thông báo đã đọc (chỉ thông báo của chính mình, RLS notif_update) */
export async function markNotifRead(id: string) {
  await supabase.from("notifications").update({ read_at: new Date().toISOString() }).eq("id", id).is("read_at", null);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Bấm thông báo trên điện thoại (public/sw.js): app mở trang chi tiết với ?n=<id thông báo>,
 * hoặc nhận tin nhắn từ service worker khi app đang mở. Ở đây đánh dấu đã đọc rồi bỏ ?n khỏi địa chỉ.
 */
export function NotifLinkHandler() {
  const loc = useLocation();
  const nav = useNavigate();
  const { refreshUnread } = useSession();

  useEffect(() => {
    const q = new URLSearchParams(loc.search);
    const id = q.get("n");
    if (!id || !UUID.test(id)) return;
    q.delete("n");
    const rest = q.toString();
    nav(`${loc.pathname}${rest ? `?${rest}` : ""}${loc.hash}`, { replace: true });
    void markNotifRead(id).then(() => refreshUnread());
  }, [loc.search, loc.pathname, loc.hash, nav, refreshUnread]);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const h = (e: MessageEvent) => {
      const d = e.data as { type?: string; url?: string } | null;
      if (d?.type !== "neo-open" || typeof d.url !== "string") return;
      try {
        const u = new URL(d.url, window.location.origin);
        if (u.origin === window.location.origin) nav(`${u.pathname}${u.search}${u.hash}`);
      } catch { /* địa chỉ lạ: bỏ qua */ }
    };
    navigator.serviceWorker.addEventListener("message", h);
    return () => navigator.serviceWorker.removeEventListener("message", h);
  }, [nav]);

  return null;
}
