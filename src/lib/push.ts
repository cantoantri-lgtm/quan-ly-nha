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
