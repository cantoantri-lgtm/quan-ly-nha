/* Service worker của app: chỉ nhận thông báo đẩy (SQL 165, edge function "push"). Không lưu đệm trang. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch { d = { title: "Thông báo", body: event.data ? event.data.text() : "" }; }
  const title = d.title || "Thông báo";
  event.waitUntil(self.registration.showNotification(title, {
    body: d.body || "",
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    tag: d.tag || undefined,
    data: { url: d.url || "/thong-bao", id: d.tag || null },
  }));
});

// Bấm thông báo: mở trang chi tiết, kèm ?n=<id> để app đánh dấu thông báo đã đọc (src/lib/notifLink.tsx)
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const u = new URL(data.url || "/thong-bao", self.location.origin);
  if (data.id) u.searchParams.set("n", data.id);
  const url = u.href;
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) {
      if (new URL(c.url).origin === self.location.origin) {
        // app đang mở: nhờ app tự chuyển trang (không tải lại), rồi đưa cửa sổ lên trước
        c.postMessage({ type: "neo-open", url });
        try { await c.focus(); } catch { /* một số máy không cho */ }
        return;
      }
    }
    await self.clients.openWindow(url);
  })());
});
