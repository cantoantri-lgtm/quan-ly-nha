import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { supabase, friendlyError } from "../lib/supabase";
import { useSession } from "../lib/session";
import { ddmm, dow, timeAgo, todayVN } from "../lib/dates";
import { Combo, Empty, TopBar } from "../components/ui";
import "../table.css";

/* Chấm công từ máy ZKTeco (SQL 142, Edge Function cham-cong).
   Ai cũng xem được giờ của mình; quyền "Chấm công" Xem thấy mọi người; Sửa quản lý máy và gán mã. */

type Day = { day: string; profile_id: string | null; full_name: string; device_sn: string | null; pin: string | null; first_in: string; last_out: string | null; punches: number };
type Device = { sn: string; name: string; enabled: boolean; allowed_ip: string | null; push_mode: string | null; push_ver: string | null; last_seen: string | null; last_ip: string | null; last_upload: string | null; uploads: number; created_at: string };
type DevUser = { device_sn: string; pin: string; device_name: string | null; profile_id: string | null };
type Staff = { id: string; full_name: string };

const hm = (ts: string | null) => (ts ? new Intl.DateTimeFormat("vi-VN", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Ho_Chi_Minh" }).format(new Date(ts)) : "–");
const monthRange = (m: string) => {
  const [y, mo] = m.split("-").map(Number);
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return [`${m}-01`, `${m}-${String(last).padStart(2, "0")}`] as const;
};
const APP_HOST = "neo-nestly.vercel.app";

export default function Attendance() {
  const { can } = useSession();
  const admin = can("cham_cong", 2);
  const all = can("cham_cong");
  const [view, setView] = useState<"ngay" | "thang" | "may">("ngay");

  return (
    <>
      <TopBar title="Chấm công" back />
      <main className="main stack">
        <div className="chips" role="group" aria-label="Xem theo">
          <button type="button" className="chip" aria-pressed={view === "ngay"} onClick={() => setView("ngay")}>Theo ngày</button>
          <button type="button" className="chip" aria-pressed={view === "thang"} onClick={() => setView("thang")}>Theo tháng</button>
          {admin ? <button type="button" className="chip" aria-pressed={view === "may"} onClick={() => setView("may")}>Máy chấm công</button> : null}
        </div>
        {!all ? <p className="muted small" style={{ margin: 0 }}>Bạn đang xem giờ chấm công của mình.</p> : null}
        {view === "ngay" ? <ByDay /> : view === "thang" ? <ByMonth /> : <Devices />}
      </main>
    </>
  );
}

function useDays(from: string, to: string) {
  const [rows, setRows] = useState<Day[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    setRows(null); setErr(null);
    supabase.rpc("attendance_days", { p_from: from, p_to: to }).then(({ data, error }) => {
      if (error) setErr(friendlyError(error)); else setRows((data as Day[]) ?? []);
    });
  }, [from, to]);
  return { rows, err };
}

function ByDay() {
  const [day, setDay] = useState(todayVN());
  const { rows, err } = useDays(day, day);
  return (
    <section className="stack">
      <label className="field" style={{ maxWidth: 220 }}><span>Ngày</span>
        <input className="input" type="date" value={day} max={todayVN()} onChange={(e) => e.target.value && setDay(e.target.value)} /></label>
      {err ? <p className="error">{err}</p> : rows === null ? <div className="loading">Đang tải…</div> : !rows.length ? (
        <Empty title={`Chưa có ai chấm công ngày ${ddmm(day)}`}>Máy chấm công chưa gửi dữ liệu ngày này.</Empty>
      ) : (
        <div className="table-wrap">
          <table className="dt">
            <thead><tr><th scope="col">Nhân viên</th><th scope="col" className="num">Vào</th><th scope="col" className="num">Ra</th><th scope="col" className="num">Lần quẹt</th></tr></thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>
                  <th scope="row">{r.full_name}{!r.profile_id ? <><br /><span className="muted small">Chưa gán tài khoản</span></> : null}</th>
                  <td className="num">{hm(r.first_in)}</td>
                  <td className="num">{r.last_out ? hm(r.last_out) : <span className="muted">chưa có</span>}</td>
                  <td className="num">{r.punches}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function ByMonth() {
  const [month, setMonth] = useState(todayVN().slice(0, 7));
  const [from, to] = monthRange(month);
  const { rows, err } = useDays(from, to);
  const people = useMemo(() => {
    const m = new Map<string, { name: string; days: Day[] }>();
    for (const r of rows ?? []) {
      const k = r.profile_id ?? `${r.device_sn}:${r.pin}`;
      const o = m.get(k) ?? { name: r.full_name, days: [] };
      o.days.push(r); m.set(k, o);
    }
    return [...m.values()].sort((a, b) => a.name.localeCompare(b.name, "vi"));
  }, [rows]);
  const [open, setOpen] = useState<string | null>(null);
  return (
    <section className="stack">
      <label className="field" style={{ maxWidth: 220 }}><span>Tháng</span>
        <input className="input" type="month" value={month} max={todayVN().slice(0, 7)} onChange={(e) => e.target.value && setMonth(e.target.value)} /></label>
      {err ? <p className="error">{err}</p> : rows === null ? <div className="loading">Đang tải…</div> : !people.length ? (
        <Empty title="Chưa có dữ liệu chấm công tháng này" />
      ) : (
        <div className="table-wrap">
          <table className="dt">
            <thead><tr><th scope="col">Nhân viên</th><th scope="col" className="num">Ngày có chấm</th><th scope="col" className="num">Ngày thiếu giờ ra</th><th scope="col"></th></tr></thead>
            <tbody>
              {people.map((p) => (
                <Fragment key={p.name}>
                  <tr>
                    <th scope="row">{p.name}</th>
                    <td className="num">{p.days.length}</td>
                    <td className="num">{p.days.filter((d) => !d.last_out).length}</td>
                    <td><button type="button" className="btn ghost sm" aria-expanded={open === p.name} onClick={() => setOpen(open === p.name ? null : p.name)}>{open === p.name ? "Ẩn" : "Chi tiết"}</button></td>
                  </tr>
                  {open === p.name ? (
                    <tr><td colSpan={4}>
                      <div className="stack small" style={{ gap: 2 }}>
                        {[...p.days].sort((a, b) => a.day.localeCompare(b.day)).map((d) => (
                          <div key={d.day} className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap", gap: 8 }}>
                            <span>{dow(d.day)} {ddmm(d.day)}</span>
                            <span className="num">{hm(d.first_in)} → {d.last_out ? hm(d.last_out) : "chưa có giờ ra"} · {d.punches} lần</span>
                          </div>
                        ))}
                      </div>
                    </td></tr>
                  ) : null}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function Devices() {
  const { toast } = useSession();
  const [devs, setDevs] = useState<Device[] | null>(null);
  const [users, setUsers] = useState<DevUser[]>([]);
  const [staff, setStaff] = useState<Staff[]>([]);
  const load = useCallback(async () => {
    const [d, u, s] = await Promise.all([
      supabase.from("attendance_devices").select("sn,name,enabled,allowed_ip,push_mode,push_ver,last_seen,last_ip,last_upload,uploads,created_at").order("created_at"),
      supabase.from("attendance_users").select("device_sn,pin,device_name,profile_id").order("pin"),
      supabase.from("profiles").select("id,full_name").eq("is_active", true).in("role", ["quan_ly", "giam_sat", "nhan_vien"]).order("full_name"),
    ]);
    if (d.error) { toast(friendlyError(d.error)); return; }
    setDevs((d.data as Device[]) ?? []); setUsers((u.data as DevUser[]) ?? []); setStaff((s.data as Staff[]) ?? []);
  }, [toast]);
  useEffect(() => { void load(); }, [load]);

  async function patchDev(sn: string, p: Partial<Pick<Device, "name" | "enabled" | "allowed_ip">>, msg: string) {
    const { error } = await supabase.from("attendance_devices").update(p).eq("sn", sn);
    if (error) { toast(friendlyError(error)); return; }
    toast(msg); void load();
  }
  async function mapUser(u: DevUser, profileId: string) {
    const { error } = await supabase.from("attendance_users").update({ profile_id: profileId === "none" ? null : profileId, updated_at: new Date().toISOString() })
      .eq("device_sn", u.device_sn).eq("pin", u.pin);
    if (error) { toast(friendlyError(error)); return; }
    toast("Đã gán mã chấm công."); void load();
  }
  const staffOpts = useMemo(() => [["none", "Chưa gán"] as const, ...staff.map((s) => [s.id, s.full_name] as const)], [staff]);

  return (
    <section className="stack">
      <div className="card stack" style={{ padding: 14 }}>
        <h2 className="small" style={{ margin: 0 }}>Cài trên máy chấm công</h2>
        <p className="small muted" style={{ margin: 0 }}>Menu → Mạng (COMM.) → Cài đặt máy chủ đám mây:</p>
        <dl className="room-dl small" style={{ margin: 0 }}>
          <dt>Kiểu máy chủ</dt><dd>Tự động tải dữ liệu (ADMS)</dd>
          <dt>Khởi động tên miền</dt><dd>Bật</dd>
          <dt>Địa chỉ máy chủ</dt><dd><b>{APP_HOST}</b></dd>
          <dt>Cổng máy chủ</dt><dd><b>443</b></dd>
          <dt>HTTPS</dt><dd>Bật</dd>
          <dt>Máy chủ uỷ nhiệm</dt><dd>Tắt</dd>
        </dl>
        <p className="small muted" style={{ margin: 0 }}>Máy kết nối xong sẽ hiện ở dưới (chưa duyệt). Bật "Nhận dữ liệu" thì app mới lưu lần quẹt.</p>
      </div>

      {devs === null ? <div className="loading">Đang tải…</div> : !devs.length ? (
        <Empty title="Chưa có máy nào kết nối">Cài máy theo hướng dẫn trên, chờ 1 đến 2 phút rồi mở lại trang này.</Empty>
      ) : devs.map((d) => {
        const mine = users.filter((u) => u.device_sn === d.sn);
        const online = d.last_seen && Date.now() - new Date(d.last_seen).getTime() < 5 * 60_000;
        return (
          <div key={d.sn} className="card stack" style={{ padding: 14 }}>
            <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
              <b>{d.name}</b>
              <span className={`tag ${online ? "st-ok" : ""}`}>{online ? "Đang kết nối" : d.last_seen ? `Mất kết nối · ${timeAgo(d.last_seen)}` : "Chưa kết nối"}</span>
            </div>
            <p className="small muted" style={{ margin: 0 }}>Số máy {d.sn}{d.push_mode ? ` · ${d.push_mode === "ac" ? "kiểu Access Control" : "kiểu chấm công"}` : ""}{d.last_ip ? ` · IP ${d.last_ip}` : ""}
              {d.last_upload ? ` · nhận dữ liệu ${timeAgo(d.last_upload)}, tổng ${d.uploads} lần quẹt` : ""}</p>
            <label className="row small" style={{ gap: 8 }}>
              <input type="checkbox" checked={d.enabled} onChange={(e) => void patchDev(d.sn, { enabled: e.target.checked }, e.target.checked ? "Đã bật nhận dữ liệu từ máy này." : "Đã tắt nhận dữ liệu từ máy này.")} />
              Nhận dữ liệu từ máy này
            </label>
            <DevFields d={d} onSave={(p) => void patchDev(d.sn, p, "Đã lưu.")} />
            <div className="stack" style={{ gap: 6 }}>
              <b className="small">Mã nhân viên trên máy ({mine.length})</b>
              {!mine.length ? <p className="small muted" style={{ margin: 0 }}>Máy chưa gửi danh sách người. Danh sách tự hiện khi máy gửi dữ liệu hoặc khi có người quẹt.</p> : mine.map((u) => (
                <div key={u.pin} className="row" style={{ gap: 8, flexWrap: "nowrap" }}>
                  <span className="small" style={{ minWidth: 110 }}>Mã {u.pin}{u.device_name ? ` · ${u.device_name}` : ""}</span>
                  <div style={{ flex: 1 }}><Combo id={`att-${d.sn}-${u.pin}`} value={u.profile_id ?? "none"} options={staffOpts} onChange={(v) => void mapUser(u, v)} label={`Tài khoản cho mã ${u.pin}`} /></div>
                </div>
              ))}
            </div>
          </div>
        );
      })}
    </section>
  );
}

function DevFields({ d, onSave }: { d: Device; onSave: (p: { name: string; allowed_ip: string | null }) => void }) {
  const [name, setName] = useState(d.name);
  const [ip, setIp] = useState(d.allowed_ip ?? "");
  const dirty = name.trim() !== d.name || (ip.trim() || null) !== (d.allowed_ip || null);
  return (
    <div className="stack" style={{ gap: 6 }}>
      <label className="field"><span>Tên máy</span><input className="input" maxLength={60} value={name} onChange={(e) => setName(e.target.value)} placeholder="VD: Văn phòng 283 NTB" /></label>
      <label className="field"><span>Chỉ nhận từ IP (tuỳ chọn)</span>
        <input className="input" maxLength={120} value={ip} onChange={(e) => setIp(e.target.value)} placeholder={d.last_ip ? `VD: ${d.last_ip}` : "Để trống = mọi IP"} />
        <small className="muted">Điền IP mạng văn phòng để chặn thiết bị khác giả số máy. Để trống nếu mạng đổi IP.</small></label>
      {dirty ? <button type="button" className="btn secondary sm" disabled={!name.trim()} onClick={() => onSave({ name: name.trim(), allowed_ip: ip.trim() || null })}>Lưu</button> : null}
    </div>
  );
}
