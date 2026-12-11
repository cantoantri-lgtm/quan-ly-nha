import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { friendlyError, supabase } from "../lib/supabase";
import { useSession } from "../lib/session";
import { ddmm, todayVN, type DateRange } from "../lib/dates";
import { naturalCompare, paidViaLabel, parseMoney, vnd } from "../lib/money";
import { Combo, Empty, Sheet, TopBar, copyText } from "../components/ui";
import PayQR from "../components/PayQR";
import { invoiceItems, type VatLine } from "../lib/vatTemplate";
import { buildingBank, NO_BANK_MSG, type PaySettings } from "../lib/vietqr";
import "../files.css";
import "../table.css";
import "../office.css";

type Invoice = {
  id: string; contract_id: string; period: string; amount: number; due_date: string; status: "chua_thu" | "da_thu" | "huy";
  collected_at: string | null; paid_via: "thu_cong" | "chuyen_khoan" | "ck_tay" | "tien_mat" | null; finalized_at?: string | null; pay_code: string; note: string | null;
  txn_ref: string | null; txn_at: string | null;   // mã giao dịch ngân hàng do SePay gửi (SQL 084)
  transfer_note: string | null;                    // nội dung chuyển khoản không dấu (SQL 087)
  lines: InvLine[] | null; vat_amount: number | null;
  contracts: { rooms: { code: string } | null; tenants: { full_name: string; phone: string | null } | null } | null;
};
/** Một dòng hoá đơn: amount = giá đã gồm thuế; pre = tiền trước thuế; vat = tiền thuế; rate = % GTGT */
export type InvLine = { k: string; label: string; detail: string | null; amount: number; rate: number; pre: number; vat: number; by?: string; at?: string;
  /** Sửa tay (SQL 147), chỉ nội bộ: số app tính, lý do */ edited?: boolean; auto?: number; note?: string };
const room = (i: Invoice) => i.contracts?.rooms?.code ?? "?";
const monthKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
const monthLabel = (k: string) => `Tháng ${Number(k.slice(5, 7))}/${k.slice(0, 4)}`;
const shiftMonth = (k: string, n: number) => { const d = new Date(Number(k.slice(0, 4)), Number(k.slice(5, 7)) - 1 + n, 1); return monthKey(d); };

export function payLink(code: string) { return `${window.location.origin}/thanh-toan/${code}`; }
/** Giờ tiền về theo giờ Việt Nam, dạng 22/11 09:41 */
const fmtTime = (iso: string) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Ho_Chi_Minh", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })
    .formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return `${p.hour}:${p.minute} ${p.day}/${p.month}`;
};

/** Thu tiền phòng của một toà. Dùng làm trang riêng (/toa/:id/hoa-don) hoặc nhúng trong "Thu & chi toà nhà" (embedded) */
/** range (khi nhúng trong Thu & chi toà nhà): hoá đơn của các tháng nằm trong khoảng ngày, cộng hoá đơn tháng khác nhưng thu trong khoảng ngày. */
export default function Invoices({ buildingId, embedded, range }: { buildingId?: string; embedded?: boolean; range?: DateRange } = {}) {
  const params = useParams();
  const id = buildingId ?? params.id;
  const { buildings, isManager, can, toast } = useSession();
  // Quyền "Quản lý phòng trọ" mức Sửa (SQL 150): kế toán bỏ đánh dấu đã thu, sửa phiếu thu sale ghi sai
  const canFix = isManager || can("phong_tro", 2);
  const building = buildings.find((b) => b.id === id);
  const [period0, setPeriod] = useState(() => monthKey(new Date(todayVN() + "T00:00:00")));
  const period = range ? range.to.slice(0, 8) + "01" : period0;   // tháng dùng cho nút tạo hoá đơn
  const [list, setList] = useState<Invoice[]>([]);
  const [bank, setBank] = useState<PaySettings | null>(null);
  const [filter, setFilter] = useState<"" | "chua_thu" | "da_thu">("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    let q = supabase.from("invoices")
      .select("id,contract_id,period,amount,due_date,status,collected_at,paid_via,pay_code,note,lines,vat_amount,txn_ref,txn_at,transfer_note,finalized_at, contracts(rooms(code), tenants(full_name,phone))")
      .eq("building_id", id!).neq("status", "huy");
    q = range
      ? q.or(`and(period.gte.${range.from.slice(0, 8)}01,period.lte.${range.to.slice(0, 8)}01),and(collected_at.gte.${range.from},collected_at.lte.${range.to})`)
      : q.eq("period", period);
    const { data } = await q;
    setList(((data as unknown as Invoice[]) ?? []).sort((a, b) => naturalCompare(room(a), room(b))));
    setLoading(false);
  }, [id, period, range?.from, range?.to]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setLoading(true); load(); }, [load]);
  useEffect(() => {
    buildingBank(id).then(setBank);
  }, []);

  const sums = useMemo(() => {
    let total = 0, paid = 0;
    list.forEach((i) => { total += i.amount; if (i.status === "da_thu") paid += i.amount; });
    return { total, paid, left: total - paid, n: list.length, nPaid: list.filter((i) => i.status === "da_thu").length };
  }, [list]);
  const shown = list.filter((i) => !filter || i.status === filter);
  const opened = list.find((i) => i.id === openId) ?? null;

  async function generate() {
    setBusy(true);
    const { data, error } = await supabase.rpc("generate_monthly_invoices", { p_period: period });
    setBusy(false);
    if (error) { toast(friendlyError(error)); return; }
    toast(data ? `Đã tạo / cập nhật ${data} hoá đơn ${monthLabel(period).toLowerCase()}.` : "Không có hoá đơn nào để tạo hoặc cập nhật (hoá đơn đã thu giữ nguyên).");
    load();
  }

  if (!building) return embedded ? <Empty title="Không tìm thấy toà này" /> : (<><TopBar title="Hoá đơn" back /><main className="main"><Empty title="Không tìm thấy toà này" /></main></>);
  const Wrap = embedded ? "div" : "main";
  const today = todayVN();

  return (
    <>
      {embedded ? null : <TopBar title={`Thu tiền phòng · ${building.code}`} back={`/toa/${building.id}`} />}
      <Wrap className={embedded ? "stack" : "main stack"}>
        {range ? null : (
          <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}>
            <button className="btn ghost sm" onClick={() => setPeriod(shiftMonth(period, -1))} aria-label="Tháng trước">‹ Trước</button>
            <b>{monthLabel(period)}</b>
            <button className="btn ghost sm" onClick={() => setPeriod(shiftMonth(period, 1))} aria-label="Tháng sau">Sau ›</button>
          </div>
        )}
        <section className="room-stats" style={{ gridTemplateColumns: "repeat(3, minmax(0, 1fr))" }}>
          <div className="stat"><b className="num">{sums.nPaid}/{sums.n}</b><span>phòng đã thu</span></div>
          <div className="stat st-trong"><b className="num">{vnd(sums.paid)}</b><span>đã thu</span></div>
          <div className="stat st-dang_sua"><b className="num">{vnd(sums.left)}</b><span>còn lại</span></div>
        </section>
        <div className="chips" role="group" aria-label="Lọc hoá đơn">
          {([["", "Tất cả", sums.n], ["chua_thu", "Chưa thu", sums.n - sums.nPaid], ["da_thu", "Đã thu", sums.nPaid]] as ["" | "chua_thu" | "da_thu", string, number][])
            .map(([k, l, n]) => <button key={k} className="chip" aria-pressed={filter === k} onClick={() => setFilter(k)}>{l}<span className="n">{n}</span></button>)}
        </div>
        {isManager ? <button className="btn secondary sm" disabled={busy} onClick={generate}>{busy ? "Đang tạo…" : `Tạo / cập nhật hoá đơn ${monthLabel(period).toLowerCase()}`}</button> : null}
        {isManager ? <p className="muted small" style={{ margin: 0 }}>Hoá đơn gồm tiền phòng tháng này, điện và nước tháng trước, phí dịch vụ, phí xe. Nhập số điện phòng xong thì bấm lại nút này để cập nhật các hoá đơn chưa thu.</p> : null}

        {loading ? <div className="loading">Đang tải…</div> : shown.length === 0 ? (
          <Empty title="Chưa có hoá đơn">Hoá đơn tự tạo vào ngày 1 hằng tháng cho các hợp đồng đang hiệu lực. <Link to={`/toa/${building.id}/hop-dong`}>Xem hợp đồng</Link></Empty>
        ) : (
          <div className="card dn-grid cash-grid">
            <table>
              <thead><tr><th>#</th><th>Kỳ</th><th>Phòng</th><th>Khách thuê</th><th>Hạn</th><th className="r">Số tiền</th><th>Trạng thái</th><th aria-label="Thao tác"></th></tr></thead>
              <tbody>
                {shown.map((i, n) => {
                  const late = i.status === "chua_thu" && i.due_date < today;
                  return (
                    <tr key={i.id}>
                      <td className="num c-no">{n + 1}</td>
                      <td className="num c-who" data-label="Kỳ" style={{ whiteSpace: "nowrap" }}>{i.period.slice(5, 7)}/{i.period.slice(0, 4)}</td>
                      <td className="c-cat"><b>Phòng {room(i)}</b></td>
                      <td className="c-note">{i.contracts?.tenants?.full_name ?? "—"}</td>
                      <td className="num c-date" data-label="Hạn" style={{ whiteSpace: "nowrap" }}>{ddmm(i.due_date)}</td>
                      <td className="r num c-amt"><b>{vnd(i.amount)}</b></td>
                      <td className="c-st"><span className={`tag ${i.status === "da_thu" ? "st-ok" : late ? "st-late" : ""}`}>{i.status === "da_thu" ? "Đã thu" : late ? "Quá hạn" : "Chưa thu"}</span>
                        {i.status === "chua_thu" ? <><br /><span className="muted small">{i.finalized_at ? "Đã chốt" : "Tạm tính"}</span></> : null}
                        {i.status === "da_thu" ? <><br /><span className="muted small">{i.collected_at ? ddmm(i.collected_at.slice(0, 10)) : ""}{" · " + paidViaLabel(i.paid_via).toLowerCase()}</span></> : null}
                        {i.status === "da_thu" && i.txn_ref ? <><br /><span className="muted small num">GD {i.txn_ref}</span></> : null}</td>
                      <td className="cash-acts c-act"><button className="btn ghost sm" onClick={() => setOpenId(i.id)}>Xem</button></td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot><tr><td colSpan={5} className="c-cat"><b>Cộng {shown.length} hoá đơn</b></td><td className="r num c-amt"><b>{vnd(shown.reduce((t, i) => t + Number(i.amount), 0))}</b></td><td colSpan={2} className="c-empty"></td></tr></tfoot>
            </table>
          </div>
        )}
      </Wrap>
      {opened ? <InvoiceSheet inv={opened} bank={bank} canUndo={canFix} onClose={() => setOpenId(null)} onChanged={load} /> : null}
    </>
  );
}

const fmtAmt = (n: number) => new Intl.NumberFormat("vi-VN").format(Math.round(n));

type AdjCat = "so_dien" | "vao_giua_thang" | "tra_phong" | "thoa_thuan" | "tien_du" | "bo_sung_phi" | "khac";
const ADJ_CATS: [AdjCat, string][] = [["so_dien", "Số điện"], ["vao_giua_thang", "Khách vào giữa tháng"], ["tra_phong", "Khách trả phòng"],
  ["thoa_thuan", "Giá thoả thuận"], ["tien_du", "Trừ tiền dư tháng trước"], ["bo_sung_phi", "Bổ sung phí"], ["khac", "Khác"]];

function InvoiceSheet({ inv, bank, canUndo, onClose, onChanged }: { inv: Invoice; bank: PaySettings | null; canUndo: boolean; onClose: () => void; onChanged: () => void }) {
  const { toast, isLeadUp, can } = useSession();
  // Hình thức thu khi ghi nhận tay (SQL 137): tiền mặt chỉ lead sale trở lên, hoặc quyền Sửa phòng trọ (SQL 150)
  const [via, setVia] = useState<"ck_tay" | "tien_mat">("ck_tay");
  const cashOk = isLeadUp || can("phong_tro", 2);
  const VIA: ["ck_tay" | "tien_mat", string][] = cashOk ? [["ck_tay", "Chuyển khoản (khách đã chuyển)"], ["tien_mat", "Tiền mặt"]] : [["ck_tay", "Chuyển khoản (khách đã chuyển)"]];
  const viaText = via === "tien_mat" ? "tiền mặt" : "chuyển khoản";
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [fixing, setFixing] = useState(false);
  // Form thu tiền: sửa số tiền phải thu khi app tính sai (SQL 100 invoice_adjust)
  const [collect, setCollect] = useState(false);
  // Sửa số tiền từng khoản khi app tính sai (SQL 147): bắt buộc lý do, chỉ nội bộ xem
  const [editing, setEditing] = useState(false);
  const [amtStr, setAmtStr] = useState(() => fmtAmt(inv.amount));
  const [reason, setReason] = useState("");
  // Nhóm lý do điều chỉnh (SQL 138): để thống kê; khách chỉ thấy tên nhóm, không thấy ghi chú
  const [cat, setCat] = useState<AdjCat | "">("");
  const autoTotal = (inv.lines ?? []).filter((l) => l.k !== "dieu_chinh").reduce((t, l) => t + Number(l.amount), 0);
  const hasAdj = (inv.lines ?? []).some((l) => l.k === "dieu_chinh");
  const amt = parseMoney(amtStr);
  const changed = amt != null && Math.round(amt) !== Math.round(inv.amount);
  useEffect(() => { setAmtStr(fmtAmt(inv.amount)); setReason(""); setCat(""); }, [inv.amount]);
  const needWhy = () => (changed && !cat ? "Chọn lý do điều chỉnh." : null);

  async function adjust(total: number, why: string, notify = true): Promise<boolean> {
    const { error } = await supabase.rpc("invoice_adjust", { p_invoice: inv.id, p_total: total, p_reason: why, p_cat: cat || null, p_notify: notify });
    if (error) { toast(friendlyError(error)); return false; }
    return true;
  }
  async function updateQR() {
    if (amt == null || amt < 0) { toast("Nhập số tiền thu."); return; }
    const w = needWhy(); if (w) { toast(w); return; }
    setBusy(true);
    const ok = changed ? await adjust(amt, reason.trim(), false) : true;
    if (ok) await finalize();
    else setBusy(false);
  }
  /** Chốt số tiền (SQL 139): khách thấy "đã chốt" thay cho "tạm tính", nhận thông báo kèm mã QR */
  async function finalize() {
    setBusy(true);
    const { error } = await supabase.rpc("invoice_finalize", { p_invoice: inv.id });
    setBusy(false);
    if (error) { toast(friendlyError(error)); return; }
    toast("Đã chốt số tiền. Khách nhận thông báo và thấy mã QR trong app."); setCollect(false); onChanged();
  }
  async function resetAuto() {
    setBusy(true);
    const ok = await adjust(autoTotal, "");
    setBusy(false);
    if (ok) { toast("Đã trả về số app tính."); onChanged(); }
  }
  async function collectCash() {
    if (amt == null || amt <= 0) { toast("Nhập số tiền thu."); return; }
    const w = needWhy(); if (w) { toast(w); return; }
    if (!window.confirm(`Xác nhận đã nhận ${vnd(amt)} ${viaText} phòng ${room(inv)}?`)) return;
    setBusy(true);
    if (changed && !(await adjust(amt, reason.trim(), false))) { setBusy(false); return; }
    const { error } = await supabase.from("invoices").update({ status: "da_thu", paid_via: via }).eq("id", inv.id);
    setBusy(false);
    if (error) { toast(friendlyError(error)); return; }
    toast(`Đã ghi nhận thu ${vnd(amt)} ${viaText}.`); setCollect(false); onChanged();
  }

  // Khách đang chuyển khoản: tự làm mới mỗi 10 giây để thấy "Đã thu" ngay khi tiền về
  useEffect(() => {
    if (inv.status === "da_thu") return;
    const t = window.setInterval(onChanged, 10000);
    return () => window.clearInterval(t);
  }, [inv.status, onChanged]);

  async function mark(status: "da_thu" | "chua_thu") {
    setBusy(true);
    const { error } = await supabase.from("invoices").update({ status }).eq("id", inv.id);
    setBusy(false);
    if (error) { toast(friendlyError(error)); return; }
    toast(status === "da_thu" ? "Đã ghi nhận thu tiền." : "Đã bỏ đánh dấu đã thu."); setConfirm(false); onChanged();
  }

  const link = payLink(inv.pay_code);
  return (
    <Sheet open onClose={onClose} title={`Phòng ${room(inv)} · ${inv.contracts?.tenants?.full_name ?? ""}`}>
      <div className="stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <b className="num" style={{ fontSize: 20 }}>{vnd(inv.amount)}</b>
          {inv.status === "da_thu" ? <span className="paid-stamp">Đã thu · {paidViaLabel(inv.paid_via).toLowerCase()}</span> : <span className="tag">Hạn {ddmm(inv.due_date)}</span>}
        </div>
        {inv.status === "da_thu" && inv.paid_via === "chuyen_khoan" && inv.txn_ref ? (
          <div className="row small" style={{ gap: 6, flexWrap: "wrap" }}>
            <span className="muted">Mã giao dịch</span><b className="num">{inv.txn_ref}</b>
            {inv.txn_at ? <span className="muted">· tiền về {fmtTime(inv.txn_at)}</span> : null}
            <button type="button" className="btn ghost sm" onClick={async () => { await copyText(inv.txn_ref!); toast("Đã chép mã giao dịch."); }}>Chép</button>
          </div>
        ) : null}
        {inv.note ? <p className="muted small" style={{ margin: 0 }}>{inv.note}</p> : null}
        {inv.lines?.length ? (inv.status === "da_thu"
          ? <PaidLines lines={inv.lines} amount={Number(inv.amount)} room={room(inv)} period={inv.period} />
          : <InvoiceLines lines={inv.lines} />) : null}

        {inv.status !== "da_thu" ? (
          bank ? (
            <>
              <PayQR bank={bank} amount={inv.amount} code={inv.transfer_note ?? inv.pay_code} maxLen={50} toast={toast} />
              <div className="row">
                <button className="btn secondary sm" onClick={async () => { await copyText(link); toast("Đã chép link thanh toán. Dán gửi khách qua Zalo."); }}>Chép link gửi khách</button>
                {inv.contracts?.tenants?.phone ? <a className="btn ghost sm" href={`sms:${inv.contracts.tenants.phone}?body=${encodeURIComponent(`Tiền phòng ${room(inv)} ${monthLabel(inv.period)}: ${link}`)}`}>Nhắn tin</a> : null}
              </div>
            </>
          ) : <div className="error-box">{NO_BANK_MSG}</div>
        ) : null}

        {inv.status === "chua_thu" && inv.lines?.some((l) => l.k !== "dieu_chinh") ? (
          editing
            ? <EditLines inv={inv} onCancel={() => setEditing(false)} onSaved={() => { setEditing(false); onChanged(); }} />
            : <button type="button" className="btn ghost sm" style={{ alignSelf: "flex-start" }} disabled={busy} onClick={() => setEditing(true)}>Sửa chi tiết từng khoản</button>
        ) : null}
        {inv.status === "chua_thu" && hasAdj ? (
          <div className="row small" style={{ justifyContent: "space-between", gap: 6 }}>
            <span className="muted">App tính {vnd(autoTotal)}, đã điều chỉnh thành {vnd(inv.amount)}.</span>
            <button type="button" className="btn ghost sm" disabled={busy} onClick={resetAuto}>Về số app tính</button>
          </div>
        ) : null}
        {inv.status === "chua_thu" ? (
          <div className="row small" style={{ justifyContent: "space-between", gap: 8 }}>
            {inv.finalized_at
              ? <span className="muted">Đã chốt số tiền, khách thấy số này.</span>
              : <span className="muted">Tạm tính: khách thấy chữ "Tạm tính" đến khi sale chốt.</span>}
            {!inv.finalized_at && !collect ? <button type="button" className="btn secondary sm" disabled={busy} onClick={() => void finalize()}>Chốt và gửi khách</button> : null}
          </div>
        ) : null}
        {inv.status === "chua_thu" ? (
          collect ? (
            <div className="card stack" style={{ padding: 12, gap: 8, background: "var(--surface-2)" }}>
              <b>Thu tiền phòng {room(inv)}</b>
              <label className="field"><span>Số tiền thu (đ)</span>
                <input className="input num" inputMode="decimal" value={amtStr} onChange={(e) => setAmtStr(e.target.value)} autoFocus />
                <small className="muted">{inv.lines?.length ? `App tính ${vnd(autoTotal)}${hasAdj ? `, hoá đơn đang là ${vnd(inv.amount)}` : ""}. ` : ""}Sửa nếu app tính sai.</small></label>
              {changed ? (
                <>
                  <label className="field"><span>Lý do điều chỉnh *</span>
                    <Combo id="inv-cat" value={cat} options={ADJ_CATS} onChange={setCat} placeholder="Chọn lý do" label="Lý do điều chỉnh" />
                    <small className="muted">{amt != null ? `${amt > inv.amount ? "Tăng" : "Giảm"} ${vnd(Math.abs(amt - inv.amount))}. Khách chỉ thấy tên lý do. Kế toán và Quản lý nhận thông báo.` : ""}</small></label>
                  <label className="field"><span>Ghi chú nội bộ</span>
                    <input className="input" maxLength={110} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="VD: số đầu kỳ đúng 12340, khách vào 16/11" /></label>
                </>
              ) : null}
              {changed && bank ? (
                <button className="btn secondary block" disabled={busy} onClick={updateQR}>Chốt {amt != null ? vnd(amt) : ""} và gửi khách chuyển khoản</button>
              ) : null}
              <label className="field"><span>Hình thức thu</span>
                <Combo id="inv-via" value={via} options={VIA} onChange={setVia} label="Hình thức thu" />
                {!cashOk ? <small className="muted">Thu tiền mặt do lead sale trở lên ghi nhận.</small> : null}</label>
              <button className="btn block" disabled={busy || amt == null || amt <= 0} onClick={collectCash}>{busy ? "Đang lưu…" : `Xác nhận đã thu ${viaText}${amt != null ? ` ${vnd(amt)}` : ""}`}</button>
              <button type="button" className="btn ghost sm" onClick={() => { setCollect(false); setAmtStr(fmtAmt(inv.amount)); setReason(""); setCat(""); }}>Huỷ</button>
            </div>
          ) : (
            <button className="btn block" disabled={busy} onClick={() => setCollect(true)}>Ghi nhận đã thu / điều chỉnh số tiền</button>
          )
        ) : canUndo ? (
          confirm ? (
            <div className="row">
              <span className="small" style={{ flex: 1 }}>Bỏ đánh dấu đã thu?</span>
              <button className="btn secondary sm" onClick={() => setConfirm(false)}>Giữ nguyên</button>
              <button className="btn danger sm" disabled={busy} onClick={() => mark("chua_thu")}>Bỏ đánh dấu</button>
            </div>
          ) : fixing ? (
            <FixPaid inv={inv} onCancel={() => setFixing(false)} onSaved={() => { setFixing(false); onChanged(); }} />
          ) : (
            <div className="row">
              <button className="btn secondary" onClick={() => setFixing(true)}>Sửa phiếu thu</button>
              <button className="btn ghost" onClick={() => setConfirm(true)}>Bỏ đánh dấu đã thu</button>
            </div>
          )
        ) : null}
      </div>
    </Sheet>
  );
}

/** Sửa phiếu thu đã ghi (SQL 157 invoice_fix_paid_lines): nhập lại từng khoản thực thu giống bảng app tính
 *  (Tiền phòng, Tiền điện nước, Tiền dịch vụ khác, Thu khác; trước thuế, thuế suất, tiền thuế, thành tiền), ngày thu, hình thức.
 *  Phiếu khớp chuyển khoản tự động: chỉ chia lại khoản, tổng giữ nguyên. Lý do bắt buộc, lưu vào ghi chú hoá đơn. */
type FixK = "phong" | "dien" | "dich_vu" | "khac";
type FixRow = { k: FixK; label: string; pre: string; rate: number; amt: string; detail: string };
const FIX_TITLE: Record<FixK, string> = { phong: "Tiền phòng", dien: "Tiền điện nước", dich_vu: "Tiền dịch vụ khác", khac: "Thu khác" };
const RATES: [string, string][] = [["10", "10%"], ["8", "8%"], ["5", "5%"], ["0", "0%"]];
const mmyy = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const prevMonth = (iso: string) => { const y = Number(iso.slice(0, 4)), m = Number(iso.slice(5, 7)); return m === 1 ? `12/${y - 1}` : `${String(m - 1).padStart(2, "0")}/${y}`; };
const preOf = (a: number, r: number) => Math.round(a / (1 + r / 100));

function fixRows(inv: Invoice): FixRow[] {
  const code = room(inv), p = inv.period;
  const def: Record<FixK, { label: string; rate: number }> = {
    phong: { label: `Tiền thuê phòng ${code} tháng ${mmyy(p)}`, rate: 10 },
    dien: { label: `Tiền điện, nước tháng ${prevMonth(p)}`, rate: 8 },
    dich_vu: { label: `Phí dịch vụ tháng ${mmyy(p)}`, rate: 8 },
    khac: { label: `Thu khác tháng ${mmyy(p)}`, rate: 8 },
  };
  const sum: Record<FixK, { a: number; rate: number | null; detail: string[]; label: string | null }> = {
    phong: { a: 0, rate: null, detail: [], label: null }, dien: { a: 0, rate: null, detail: [], label: null },
    dich_vu: { a: 0, rate: null, detail: [], label: null }, khac: { a: 0, rate: null, detail: [], label: null },
  };
  const lines = inv.lines ?? [];
  if (lines.length && !lines.some((l) => l.k === "dieu_chinh")) {
    // chưa có điều chỉnh: lấy đúng từng dòng (điện + nước gộp; xe, khoản khác vào Thu khác)
    for (const l of lines) {
      const k: FixK = l.k === "phong" ? "phong" : l.k === "dien" || l.k === "nuoc" ? "dien" : l.k === "dich_vu" ? "dich_vu" : "khac";
      sum[k].a += Number(l.amount); sum[k].rate ??= Number(l.rate);
      if (l.detail) sum[k].detail.push(l.detail);
      if ((l as InvLine & { fix?: boolean }).fix) sum[k].label = l.label;
    }
  } else if (lines.length) {
    // có điều chỉnh: dùng số đã trừ điều chỉnh, giống dòng trên hoá đơn GTGT
    const items = invoiceItems({ collected_at: "", period: p, room_code: code, building_address: null, tenant_name: "", phone: null, id_number: null, id_type: null, id_address: null,
      amount: Number(inv.amount), content: "", lines: lines as unknown as VatLine[], paid_via: null });
    for (const it of items) {
      const k: FixK = it.group === "phong" ? "phong" : it.group === "dien_nuoc" ? "dien" : it.group === "dich_vu" ? "dich_vu" : "khac";
      sum[k].a += it.gross; sum[k].rate ??= it.rate;
    }
  } else { sum.phong.a = Number(inv.amount); }
  return (["phong", "dien", "dich_vu", "khac"] as FixK[]).map((k) => {
    const rate = sum[k].rate ?? def[k].rate, a = Math.max(0, Math.round(sum[k].a));
    return { k, label: sum[k].label ?? def[k].label, rate, amt: a ? fmtAmt(a) : "", pre: a ? fmtAmt(preOf(a, rate)) : "", detail: sum[k].detail.join("; ") };
  });
}

function FixPaid({ inv, onCancel, onSaved }: { inv: Invoice; onCancel: () => void; onSaved: () => void }) {
  const { toast } = useSession();
  const auto = inv.paid_via === "chuyen_khoan";
  const [day, setDay] = useState(inv.collected_at?.slice(0, 10) ?? todayVN());
  const [via, setVia] = useState<"ck_tay" | "tien_mat">(inv.paid_via === "tien_mat" ? "tien_mat" : "ck_tay");
  const [rows, setRows] = useState<FixRow[]>(() => fixRows(inv));
  const [why, setWhy] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (i: number, p: Partial<FixRow>) => setRows((r) => r.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const amtOf = (r: FixRow) => parseMoney(r.amt) ?? 0;
  const total = rows.reduce((t, r) => t + Math.round(amtOf(r)), 0);
  const bad = rows.some((r) => r.amt.trim() !== "" && (parseMoney(r.amt) == null || (parseMoney(r.amt) ?? 0) < 0));
  const diff = total - Math.round(Number(inv.amount));
  async function save() {
    if (bad) { toast("Số tiền không hợp lệ."); return; }
    if (total <= 0) { toast("Nhập số tiền các khoản."); return; }
    if (auto && diff) { toast(`Phiếu khớp chuyển khoản tự động: tổng các khoản phải đúng ${vnd(inv.amount)}.`); return; }
    if (why.trim().length < 5) { toast("Ghi lý do sửa (ít nhất 5 ký tự)."); return; }
    setBusy(true);
    const lines = rows.filter((r) => amtOf(r) > 0).map((r) => ({ k: r.k, label: r.label.trim() || FIX_TITLE[r.k], detail: r.detail.trim(), amount: Math.round(amtOf(r)), rate: r.rate }));
    const { error } = await supabase.rpc("invoice_fix_paid_lines", { p_invoice: inv.id, p_collected_at: auto ? inv.collected_at : day, p_via: auto ? inv.paid_via : via, p_lines: lines, p_reason: why.trim() });
    setBusy(false);
    if (error) { toast(friendlyError(error)); return; }
    toast("Đã sửa phiếu thu. Người ghi thu ban đầu được báo."); onSaved();
  }
  return (
    <div className="card stack" style={{ padding: 12, gap: 10, background: "var(--surface-2)" }}>
      <b>Sửa phiếu thu</b>
      <small className="muted">Đang ghi: {vnd(inv.amount)} · {inv.collected_at ? ddmm(inv.collected_at.slice(0, 10)) : "?"} · {paidViaLabel(inv.paid_via).toLowerCase()}. Nhập đúng số đã thu của từng khoản. Gõ thành tiền hoặc trước thuế, app tự tính phần còn lại.</small>
      {auto ? <small className="muted">Phiếu khớp chuyển khoản tự động: chỉ chia lại các khoản, tổng giữ đúng {vnd(inv.amount)}.</small> : (
        <div className="row">
          <label className="field" style={{ flex: "1 1 140px" }}><span>Ngày tiền vào / ngày thu</span>
            <input className="input" type="date" value={day} max={todayVN()} onChange={(e) => setDay(e.target.value)} /></label>
          <label className="field" style={{ flex: "1 1 160px" }}><span>Hình thức thu</span>
            <Combo id="fix-via" value={via} options={[["ck_tay", "Chuyển khoản (đã đối chiếu)"], ["tien_mat", "Tiền mặt"]] as ["ck_tay" | "tien_mat", string][]} onChange={setVia} label="Hình thức thu" /></label>
        </div>
      )}
      {rows.map((r, i) => {
        const a = amtOf(r), pre = parseMoney(r.pre) ?? 0;
        return (
          <fieldset key={r.k} className="fix-line">
            <legend>{FIX_TITLE[r.k]}</legend>
            <input className="input" aria-label={`Tên khoản ${FIX_TITLE[r.k]}`} value={r.label} maxLength={120} onChange={(e) => set(i, { label: e.target.value })} />
            <div className="fix-grid">
              <label className="field"><span>Trước thuế</span>
                <input className="input num" inputMode="decimal" value={r.pre} onChange={(e) => {
                  const v = e.target.value, p2 = parseMoney(v);
                  set(i, { pre: v, amt: p2 != null && v.trim() ? fmtAmt(Math.round(p2 * (1 + r.rate / 100))) : "" });
                }} /></label>
              <label className="field"><span>Thuế suất</span>
                <Combo value={String(r.rate)} options={RATES} label={`Thuế suất ${FIX_TITLE[r.k]}`} onChange={(v) => {
                  const rt = Number(v); set(i, { rate: rt, pre: a ? fmtAmt(preOf(a, rt)) : r.pre });
                }} /></label>
              <label className="field"><span>Tiền thuế</span>
                <output className="input num fix-out">{a ? fmtAmt(Math.round(a) - Math.round(pre)) : "0"}</output></label>
              <label className="field"><span>Thành tiền</span>
                <input className="input num" inputMode="decimal" value={r.amt} onChange={(e) => {
                  const v = e.target.value, a2 = parseMoney(v);
                  set(i, { amt: v, pre: a2 != null && v.trim() ? fmtAmt(preOf(a2, r.rate)) : "" });
                }} /></label>
            </div>
            <input className="input small" aria-label={`Diễn giải ${FIX_TITLE[r.k]}`} placeholder={r.k === "dien" ? "Diễn giải, vd. 201 kWh × 4.000 + nước 1 người" : r.k === "khac" ? "Diễn giải, vd. gửi xe" : "Diễn giải (không bắt buộc)"}
              value={r.detail} maxLength={120} onChange={(e) => set(i, { detail: e.target.value })} />
          </fieldset>
        );
      })}
      <div className="row" style={{ justifyContent: "space-between" }}>
        <span>Tổng thực thu</span><b className="num">{vnd(total)}</b>
      </div>
      {diff ? <small style={{ color: auto ? "var(--danger)" : "var(--today)" }}>{diff > 0 ? "Tăng" : "Giảm"} {vnd(Math.abs(diff))} so với đang ghi.</small> : null}
      <label className="field"><span>Lý do sửa *</span>
        <input className="input" maxLength={200} value={why} onChange={(e) => setWhy(e.target.value)} placeholder="VD: tiền điện sale ghi vào điều chỉnh, chia lại đúng khoản" /></label>
      <div className="row">
        <button className="btn" disabled={busy || bad || (auto && diff !== 0)} onClick={() => void save()}>{busy ? "Đang lưu…" : "Lưu phiếu thu"}</button>
        <button type="button" className="btn ghost" disabled={busy} onClick={onCancel}>Huỷ</button>
      </div>
    </div>
  );
}

/** Sửa số tiền, diễn giải từng khoản (SQL 147 invoice_edit_lines). Lý do bắt buộc, chỉ nhân viên xem; khách thấy số mới. */
function EditLines({ inv, onCancel, onSaved }: { inv: Invoice; onCancel: () => void; onSaved: () => void }) {
  const { toast } = useSession();
  const base = (inv.lines ?? []).filter((l) => l.k !== "dieu_chinh");
  const [rows, setRows] = useState(() => base.map((l) => ({ amt: fmtAmt(Number(l.amount)), detail: l.detail ?? "" })));
  const [why, setWhy] = useState("");
  const [busy, setBusy] = useState(false);
  const items = base.flatMap((l, i) => {
    const a = parseMoney(rows[i].amt);
    const d = rows[i].detail.trim();
    if (a == null) return [];
    if (Math.round(a) === Math.round(Number(l.amount)) && d === (l.detail ?? "").trim()) return [];
    return [{ k: l.k, label: l.label, amount: Math.round(a), detail: d }];
  });
  const bad = base.some((_, i) => { const a = parseMoney(rows[i].amt); return a == null || a < 0; });
  const newTotal = base.reduce((t, _, i) => t + (parseMoney(rows[i].amt) ?? 0), 0)
    + (inv.lines ?? []).filter((l) => l.k === "dieu_chinh").reduce((t, l) => t + Number(l.amount), 0);
  async function save() {
    if (bad) { toast("Số tiền không hợp lệ."); return; }
    if (!items.length) { toast("Chưa sửa khoản nào."); return; }
    if (why.trim().length < 5) { toast("Ghi lý do điều chỉnh (ít nhất 5 ký tự)."); return; }
    setBusy(true);
    const { error } = await supabase.rpc("invoice_edit_lines", { p_invoice: inv.id, p_items: items, p_reason: why.trim(), p_notify: !!inv.finalized_at });
    setBusy(false);
    if (error) { toast(friendlyError(error)); return; }
    toast("Đã sửa hoá đơn. Kế toán, Quản lý nhận thông báo."); onSaved();
  }
  return (
    <div className="card stack" style={{ padding: 12, gap: 10, background: "var(--surface-2)" }}>
      <b>Sửa chi tiết hoá đơn phòng {room(inv)}</b>
      {base.map((l, i) => (
        <div key={`${l.k}-${i}`} className="stack" style={{ gap: 4 }}>
          <label className="field"><span>{l.label}{l.edited ? ` · app tính ${vnd(Number(l.auto ?? 0))}` : ""}</span>
            <input className="input num" inputMode="decimal" value={rows[i].amt}
              onChange={(e) => setRows((r) => r.map((x, j) => (j === i ? { ...x, amt: e.target.value } : x)))} /></label>
          <input className="input small" aria-label={`Diễn giải ${l.label}`} placeholder="Diễn giải (khách thấy), vd. 302 kWh × 4.000" value={rows[i].detail}
            onChange={(e) => setRows((r) => r.map((x, j) => (j === i ? { ...x, detail: e.target.value } : x)))} />
        </div>
      ))}
      <label className="field"><span>Lý do điều chỉnh * (chỉ nội bộ xem)</span>
        <textarea className="input" rows={2} maxLength={200} value={why} onChange={(e) => setWhy(e.target.value)}
          placeholder="VD: đồng hồ điện ghi nhầm, số cuối đúng 578" />
        <small className="muted">Khách chỉ thấy số tiền và diễn giải mới. Tổng mới {vnd(newTotal)}{Math.round(newTotal) !== Math.round(inv.amount) ? ` (đang ${vnd(inv.amount)})` : ""}. Nhập lại đúng số app tính để bỏ phần sửa.</small></label>
      <div className="row" style={{ gap: 8 }}>
        <button className="btn" disabled={busy || bad || !items.length || why.trim().length < 5} onClick={() => void save()}>{busy ? "Đang lưu…" : "Lưu chỉnh sửa"}</button>
        <button type="button" className="btn ghost" onClick={onCancel}>Huỷ</button>
      </div>
    </div>
  );
}

/** Bảng các dòng hoá đơn: giá đã gồm thuế, tách tiền trước thuế và thuế GTGT theo từng dòng */
/** Phiếu đã thu: chỉ hiện số tiền thực thu theo từng nhóm khoản (đã trừ điều chỉnh, giống dòng trên hoá đơn GTGT),
 *  không hiện tiền app tự tính, trước thuế, GTGT (anh Trí chốt 11/12/2026). */
function PaidLines({ lines, amount, room: code, period }: { lines: InvLine[]; amount: number; room: string; period: string | null }) {
  const direct = !lines.some((l) => l.k === "dieu_chinh");
  const items = direct ? lines.map((l) => ({ name: l.label + (l.detail ? ` (${l.detail})` : ""), gross: Number(l.amount) })) : invoiceItems({ collected_at: "", period, room_code: code, building_address: null, tenant_name: "", phone: null, id_number: null, id_type: null, id_address: null,
    amount, content: "", lines: lines as unknown as VatLine[], paid_via: null }).filter((it) => it.gross > 0);
  return (
    <div className="dt-wrap">
      <table className="dt inv-lines">
        <thead><tr><th>Khoản đã thu</th><th className="r">Số tiền</th></tr></thead>
        <tbody>{items.map((it, i) => <tr key={i}><td>{it.name}</td><td className="r num"><b>{vnd(it.gross)}</b></td></tr>)}</tbody>
        <tfoot><tr><td>Cộng</td><td className="r num"><b>{vnd(amount)}</b></td></tr></tfoot>
      </table>
    </div>
  );
}

export function InvoiceLines({ lines }: { lines: InvLine[] }) {
  const pre = lines.reduce((t, l) => t + Number(l.pre), 0), vat = lines.reduce((t, l) => t + Number(l.vat), 0), all = lines.reduce((t, l) => t + Number(l.amount), 0);
  return (
    <div className="dt-wrap">
      <table className="dt inv-lines">
        <thead><tr><th>Khoản</th><th className="r">Trước thuế</th><th className="r">GTGT</th><th className="r">Thành tiền</th></tr></thead>
        <tbody>
          {lines.map((l, i) => (
            <tr key={i}>
              <td>{l.label}{l.detail ? <div className="t2">{l.detail}</div> : null}{l.k === "dieu_chinh" && (l.by || l.at) ? <div className="t2">{[l.by, l.at].filter(Boolean).join(" · ")}</div> : null}
                {l.edited ? <div className="t2 inv-edited">Đã sửa, app tính {vnd(Number(l.auto ?? 0))} · {[l.note, l.by, l.at].filter(Boolean).join(" · ")} (nội bộ)</div> : null}</td>
              <td className="r num">{vnd(l.pre)}</td>
              <td className="r num">{l.k === "dieu_chinh" ? "—" : <>{vnd(l.vat)}<div className="t2">{l.rate}%</div></>}</td>
              <td className="r num"><b>{vnd(l.amount)}</b></td>
            </tr>
          ))}
        </tbody>
        <tfoot><tr><td>Cộng</td><td className="r num">{vnd(pre)}</td><td className="r num">{vnd(vat)}</td><td className="r num"><b>{vnd(all)}</b></td></tr></tfoot>
      </table>
    </div>
  );
}
