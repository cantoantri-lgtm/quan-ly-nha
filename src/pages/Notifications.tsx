import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { supabase } from "../lib/supabase";
import { useSession } from "../lib/session";
import { timeAgo } from "../lib/dates";
import { Empty, TopBar } from "../components/ui";
import { currentPush, disablePush, enablePush, isIOS, isStandalone, pushSupported } from "../lib/push";

type N = { id: string; type: string; title: string; body: string | null; entity_type: string | null; entity_id: string | null; read_at: string | null; created_at: string };

export default function Notifications() {
  const { refreshUnread, isCustomer } = useSession();
  const [items, setItems] = useState<N[]>([]);
  const [loading, setLoading] = useState(true);
  const nav = useNavigate();

  const load = useCallback(async () => {
    const { data } = await supabase.from("notifications").select("*").order("created_at", { ascending: false }).limit(100);
    setItems((data as N[]) ?? []);
    setLoading(false);
  }, []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    const h = () => load();
    window.addEventListener("neo:notification", h);
    return () => window.removeEventListener("neo:notification", h);
  }, [load]);

  async function open(n: N) {
    if (!n.read_at) {
      await supabase.from("notifications").update({ read_at: new Date().toISOString() }).eq("id", n.id);
      refreshUnread();
    }
    if (n.entity_type === "task" && n.entity_id) nav(`/viec/${n.entity_id}`);
    else if (n.entity_type === "project" && n.entity_id) nav(`/du-an/${n.entity_id}`);
    else if (n.entity_type === "request" && n.entity_id) nav(`/van-phong/${n.entity_id}`);
    else if (n.entity_type === "feedback" && n.entity_id) nav(`/phan-anh/${n.entity_id}`);
    else if (n.entity_type === "customer") nav(isCustomer ? "/thong-tin" : `/khach-hang/${n.entity_id}`);
    else if (n.entity_type === "bill") nav(isCustomer ? "/thanh-toan-cua-toi" : "/thu-tien-khach");
    else if (n.entity_type === "building_meter" && n.entity_id) nav(`/toa/${n.entity_id}/dien-nuoc`);
    else if (n.entity_type === "building" && n.entity_id) nav(`/toa/${n.entity_id}`);
    else if (n.entity_type === "vat_day") nav("/hoa-don-gtgt");
    else if (n.entity_type === "viewing") nav("/lich-xem-phong");
    else if (n.entity_type === "ota_booking") nav("/dat-phong-ota");
    else load();
  }

  async function readAll() {
    await supabase.from("notifications").update({ read_at: new Date().toISOString() }).is("read_at", null);
    refreshUnread();
    load();
  }

  const unread = items.filter((n) => !n.read_at).length;

  return (
    <>
      <TopBar title="Thông báo" action={unread ? <button className="tb-action" onClick={readAll}>Đã đọc hết</button> : null} />
      <main className="main stack">
        <PushCard />
        {loading ? <div className="loading">Đang tải…</div> : items.length === 0 ? (
          <Empty title="Chưa có thông báo">Bạn sẽ nhận thông báo khi được giao việc, khi việc sắp đến hạn hoặc trễ hạn.</Empty>
        ) : (
          <section className="card">
            {items.map((n) => (
              <div key={n.id} className={`notif${n.read_at ? "" : " unread"}`} role="button" tabIndex={0}
                onClick={() => open(n)} onKeyDown={(e) => e.key === "Enter" && open(n)}>
                <span className="dot" aria-hidden="true" />
                <div>
                  <div className="nt">{n.title}</div>
                  {n.body ? <div className="nb">{n.body}</div> : null}
                  <div className="nw">{timeAgo(n.created_at)}</div>
                </div>
              </div>
            ))}
          </section>
        )}
      </main>
    </>
  );
}

/** Bật / tắt thông báo đẩy trên máy đang dùng (SQL 165) */
function PushCard() {
  const { toast } = useSession();
  const [on, setOn] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { void currentPush().then((s) => setOn(!!s)).catch(() => setOn(false)); }, []);
  const iosNeedsHome = isIOS() && !isStandalone();
  async function toggle() {
    setBusy(true);
    try {
      if (on) { await disablePush(); setOn(false); toast("Đã tắt thông báo trên máy này."); }
      else { await enablePush(); setOn(true); toast("Đã bật. Em gửi một thông báo thử."); await supabase.rpc("push_test"); }
    } catch (e) { toast((e as Error).message); }
    setBusy(false);
  }
  return (
    <section className="card stack" style={{ padding: 14, gap: 8 }}>
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap", gap: 8 }}>
        <div className="stack" style={{ gap: 2 }}>
          <b>Thông báo trên điện thoại</b>
          <span className="small muted">{on ? "Máy này đang nhận thông báo, kể cả khi không mở app." : "Nhận thông báo trên màn hình khoá khi có việc mới, đơn mới, phiếu cần duyệt…"}</span>
        </div>
        {pushSupported() && !iosNeedsHome ? (
          <button type="button" className={on ? "btn ghost sm" : "btn sm"} disabled={busy || on === null} onClick={() => void toggle()}>{busy ? "…" : on ? "Tắt" : "Bật"}</button>
        ) : null}
      </div>
      {iosNeedsHome ? (
        <p className="small" style={{ margin: 0 }}>Trên iPhone: mở trang này bằng Safari, bấm nút Chia sẻ › <b>Thêm vào MH chính</b>, rồi mở app từ biểu tượng trên màn hình chính và bấm Bật ở đây (cần iOS 16.4 trở lên).</p>
      ) : !pushSupported() ? (
        <p className="small muted" style={{ margin: 0 }}>Trình duyệt này không hỗ trợ thông báo đẩy. Trên Android dùng Chrome.</p>
      ) : on ? (
        <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }} disabled={busy} onClick={async () => { const { error } = await supabase.rpc("push_test"); toast(error ? error.message : "Đã gửi thông báo thử."); }}>Gửi thử</button>
      ) : null}
    </section>
  );
}
