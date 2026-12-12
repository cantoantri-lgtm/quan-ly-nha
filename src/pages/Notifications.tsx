import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { friendlyError, supabase } from "../lib/supabase";
import { useSession } from "../lib/session";
import { timeAgo } from "../lib/dates";
import { Empty, TopBar } from "../components/ui";
import { currentPush, disablePush, enablePush, isIOS, isStandalone, NOTIF_GROUPS, pushSupported } from "../lib/push";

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
    else if (n.entity_type === "ota_booking" || n.entity_type === "ota_message") nav("/dat-phong-ota");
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
  const { toast, isCustomer } = useSession();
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
      {on ? <PushGroups customer={isCustomer} /> : null}
    </section>
  );
}

/** Chọn nhóm thông báo được đẩy lên điện thoại (SQL 167). Áp cho mọi máy của người này; chuông trong app vẫn nhận đủ. */
function PushGroups({ customer }: { customer: boolean }) {
  const { toast } = useSession();
  const [muted, setMuted] = useState<string[] | null>(null);
  const [counts, setCounts] = useState<Record<string, number>>({});
  useEffect(() => {
    void Promise.all([
      supabase.from("push_prefs").select("muted").maybeSingle(),
      supabase.rpc("push_my_categories"),
    ]).then(([p, c]) => {
      setMuted(((p.data as { muted: string[] } | null)?.muted) ?? []);
      const m: Record<string, number> = {};
      ((c.data as { category: string; n: number }[] | null) ?? []).forEach((r) => { m[r.category] = r.n; });
      setCounts(m);
    });
  }, []);
  const groups = NOTIF_GROUPS.filter((g) => (customer ? g.customer : g.staff));
  async function flip(key: string) {
    if (!muted) return;
    const next = muted.includes(key) ? muted.filter((x) => x !== key) : [...muted, key];
    const prev = muted;
    setMuted(next);
    const { error } = await supabase.rpc("push_set_muted", { p_muted: next });
    if (error) { setMuted(prev); toast(friendlyError(error)); }
  }
  const onCount = muted ? groups.filter((g) => !muted.includes(g.key)).length : groups.length;
  return (
    <details>
      <summary className="small">Chọn loại thông báo hiện trên điện thoại ({onCount}/{groups.length} đang bật)</summary>
      {muted === null ? <div className="loading">Đang tải…</div> : (
        <div className="stack" style={{ gap: 2, marginTop: 8 }}>
          {groups.map((g) => (
            <label key={g.key} className="row" style={{ flexWrap: "nowrap", alignItems: "flex-start", gap: 10, padding: "6px 0" }}>
              <input type="checkbox" checked={!muted.includes(g.key)} onChange={() => void flip(g.key)} style={{ marginTop: 3 }} />
              <span className="stack" style={{ gap: 0 }}>
                <span>{g.label}</span>
                <span className="small muted">{g.hint}{counts[g.key] ? ` · ${counts[g.key]} trong 30 ngày qua` : ""}</span>
              </span>
            </label>
          ))}
          <p className="small muted" style={{ margin: 0 }}>Áp dụng cho mọi máy anh/chị đã bật. Loại đã tắt vẫn hiện trong chuông của app.</p>
        </div>
      )}
    </details>
  );
}
