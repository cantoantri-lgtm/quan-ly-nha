import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { supabase } from "../lib/supabase";
import { useSession } from "../lib/session";
import { todayVN } from "../lib/dates";
import { paidViaLabel, parseMoney, vnd } from "../lib/money";
import { Empty, Sheet, TopBar } from "../components/ui";
import PayQR from "../components/PayQR";
import { buildingBank } from "../lib/vietqr";
import type { PaySettings } from "../lib/vietqr";
import { invMonth, loadCustInvoices, payHref, type CustInvoice } from "../lib/custInvoices";
import "../feedback.css";

type Kind = "tien_phong" | "dien" | "nuoc" | "phi_dich_vu" | "tien_coc" | "phieu_thu";
type Status = "chua_thanh_toan" | "cho_xac_nhan" | "da_thanh_toan" | "huy";
type Bill = {
  id: string; customer_id: string; kind: Kind; period: string | null; amount: number; due_date: string | null;
  status: Status; pay_code: string; note: string | null; reported_at: string | null; reported_note: string | null;
  confirmed_at: string | null; txn_ref?: string | null; created_at: string; lines: { label: string; amount: number; detail?: string }[] | null; building_id: string | null; room_id: string | null;
  customer?: { full_name: string; phone: string | null } | null;
};
const KIND: Record<Kind, string> = { tien_phong: "Tiền phòng", dien: "Tiền điện", nuoc: "Tiền nước", phi_dich_vu: "Phí dịch vụ", tien_coc: "Tiền cọc", phieu_thu: "Phiếu thu tháng" };
const STATUS: Record<Status, string> = { chua_thanh_toan: "Chưa thanh toán", cho_xac_nhan: "Chờ xác nhận", da_thanh_toan: "Đã thanh toán", huy: "Đã huỷ" };
const monthLabel = (p: string | null) => (p ? `T${p.slice(5, 7)}/${p.slice(0, 4)}` : "");
const dmy = (d: string | null) => (d ? d.slice(8, 10) + "/" + d.slice(5, 7) : "");

/** Nội dung chuyển khoản theo khoản, số tiền mặc định là nghìn đồng, không dấu (giống hoá đơn tiền phòng, SQL 089):
 *  "<mã KH> 3500T 420D 200N 150DV" · T trọ · D điện · N nước · DV dịch vụ · C cọc · PS khác.
 *  Mã KH luôn đứng đầu để hệ thống tự đối soát; quá 50 ký tự thì "<mã> TONG <tổng>". */
export function transferContent(b: Pick<Bill, "kind" | "amount" | "pay_code" | "lines">): string {
  const sum = { T: 0, D: 0, N: 0, DV: 0, C: 0, PS: 0 };
  if (b.lines?.length) {
    for (const l of b.lines) {
      if (l.label.startsWith("Tiền phòng")) sum.T += l.amount;
      else if (l.label === "Tiền điện") sum.D += l.amount;
      else if (l.label === "Tiền nước") sum.N += l.amount;
      else if (l.label === "Phí dịch vụ") sum.DV += l.amount;
      else sum.PS += l.amount;
    }
  } else if (b.kind === "tien_phong") sum.T = b.amount;
  else if (b.kind === "tien_coc") sum.C = b.amount;
  else if (b.kind === "dien") sum.D = b.amount;
  else if (b.kind === "nuoc") sum.N = b.amount;
  else if (b.kind === "phi_dich_vu") sum.DV = b.amount;
  else sum.PS = b.amount;
  const k = (a: number) => (a % 1000 === 0 ? String(a / 1000) : (Math.round(a / 100) / 10).toFixed(1));
  const used = (Object.entries(sum) as [string, number][]).filter(([, a]) => a !== 0);
  const full = [b.pay_code, ...used.map(([c, a]) => `${k(a)}${c}`)].join(" ");
  if (full.length <= BANK_NOTE_MAX) return full;
  return `${b.pay_code} TONG ${k(used.reduce((t, [, a]) => t + a, 0))}`;
}
export const BANK_NOTE_MAX = 50;

function useBank(buildingId: string | null | undefined) {
  const [bank, setBank] = useState<PaySettings | null>(null);
  useEffect(() => { setBank(null); buildingBank(buildingId).then(setBank); }, [buildingId]);
  return bank;
}

function BillRow({ b, onClick, who }: { b: Bill; onClick: () => void; who?: boolean }) {
  const late = b.status === "chua_thanh_toan" && b.due_date && b.due_date < todayVN();
  return (
    <button className="card" style={{ textAlign: "left", width: "100%" }} onClick={onClick}>
      <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}>
        <b>{KIND[b.kind]} {monthLabel(b.period)}</b>
        <b className="num">{vnd(b.amount)}</b>
      </div>
      <div className="muted small">
        {who && b.customer ? b.customer.full_name + " · " : ""}{STATUS[b.status]}
        {b.due_date ? ` · hạn ${dmy(b.due_date)}` : ""}{late ? " · quá hạn" : ""}
      </div>
    </button>
  );
}

/** Khách: xem khoản phải trả và chuyển khoản vào tài khoản của toà */
export function MyPayments() {
  const { toast } = useSession();
  const [rows, setRows] = useState<Bill[] | null>(null);
  const [invs, setInvs] = useState<CustInvoice[]>([]);
  const [sel, setSel] = useState<Bill | null>(null);
  const bank = useBank(sel?.building_id);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const [{ data }, iv] = await Promise.all([
      supabase.from("customer_bills").select("*").neq("status", "huy").order("created_at", { ascending: false }),
      loadCustInvoices(),
    ]);
    setInvs(iv);
    setRows((data as Bill[]) ?? []);
  }, []);
  useEffect(() => { load(); }, [load]);

  async function report() {
    if (!sel) return;
    setBusy(true);
    const { error } = await supabase.rpc("cbill_report_paid", { p_bill: sel.id, p_note: note });
    setBusy(false);
    if (error) { toast(error.message); return; }
    toast("Đã báo cho công ty. Công ty sẽ xác nhận khi nhận được tiền."); setSel(null); setNote(""); load();
  }
  const open = (rows ?? []).filter((b) => b.status !== "da_thanh_toan");
  const done = (rows ?? []).filter((b) => b.status === "da_thanh_toan");
  return (
    <>
      <TopBar title="Thanh toán" back="/thong-tin" />
      <main className="main stack">
        {rows !== null && invs.length ? (
          <>
            <h2 className="small muted" style={{ margin: 0 }}>Hoá đơn tiền phòng</h2>
            {invs.map((i) => (
              <a key={i.id} className="card list-row" style={{ padding: 12, textDecoration: "none", color: "inherit" }} href={i.status === "chua_thu" ? payHref(i.pay_code) : undefined}>
                <div className="grow">
                  <div className="name">Phòng {i.room_code} · tháng {invMonth(i.period)}</div>
                  <div className="muted small">
                    {i.status === "da_thu"
                      ? `Đã thanh toán${i.paid_via && i.paid_via !== "thu_cong" ? ` · ${paidViaLabel(i.paid_via).replace(" (tự động)", "").toLowerCase()}` : ""}${i.txn_ref ? ` · mã GD ${i.txn_ref}` : ""}`
                      : `${i.finalized ? "Chưa thanh toán" : "Tạm tính, chờ nhân viên chốt"} · hạn ${dmy(i.due_date)}${i.due_date < todayVN() ? " · quá hạn" : ""} · bấm để xem QR`}
                  </div>
                  {i.status === "chua_thu" && i.lines?.length ? (
                    <div className="small stack" style={{ gap: 2, marginTop: 6 }}>
                      {i.lines.map((l, k) => (
                        <div key={k} className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap", gap: 8 }}>
                          <span className="muted">{l.label}{l.detail ? ` · ${l.detail}` : ""}</span><span className="num">{vnd(Number(l.amount))}</span>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
                <span style={{ textAlign: "right" }}><b className="num">{vnd(i.amount)}</b>{i.status === "chua_thu" && !i.finalized ? <><br /><span className="tag">Tạm tính</span></> : null}</span>
              </a>
            ))}
          </>
        ) : null}
        {rows === null ? <div className="loading">Đang tải…</div> : rows.length === 0 ? (invs.length ? null : <Empty title="Chưa có khoản nào cần thanh toán." />) : (
          <>
            {open.length ? <h2 className="small muted" style={{ margin: 0 }}>Cần thanh toán</h2> : null}
            {open.map((b) => <BillRow key={b.id} b={b} onClick={() => setSel(b)} />)}
            {done.length ? <h2 className="small muted" style={{ margin: "8px 0 0" }}>Đã thanh toán</h2> : null}
            {done.map((b) => <BillRow key={b.id} b={b} onClick={() => setSel(b)} />)}
          </>
        )}
      </main>
      <Sheet open={!!sel} onClose={() => setSel(null)} title={sel ? `${KIND[sel.kind]} ${monthLabel(sel.period)}` : ""}>
        {sel ? (
          <div className="stack">
            <p style={{ margin: 0 }}><b className="num">{vnd(sel.amount)}</b> · {STATUS[sel.status]}{sel.due_date ? ` · hạn ${dmy(sel.due_date)}` : ""}</p>
            {sel.lines?.length ? (
              <div className="card" style={{ padding: 12 }}>
                {sel.lines.map((l, i) => (
                  <div key={i} style={{ marginBottom: 6 }}>
                    <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}><span>{l.label}</span><b className="num">{vnd(l.amount)}</b></div>
                    {l.detail ? <div className="muted small">{l.detail}</div> : null}
                  </div>
                ))}
              </div>
            ) : null}
            {sel.note ? <p className="muted small" style={{ margin: 0 }}>{sel.note}</p> : null}
            {sel.status === "chua_thanh_toan" && bank ? (
              <>
                <PayQR bank={bank} amount={sel.amount} code={transferContent(sel)} maxLen={BANK_NOTE_MAX} toast={toast} note="Quét QR bằng app ngân hàng và giữ nguyên nội dung chuyển khoản." />
                <label className="field"><span>Ghi chú cho công ty (không bắt buộc)</span>
                  <input className="input" value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} /></label>
                <button className="btn block" disabled={busy} onClick={report}>{busy ? "Đang gửi…" : "Tôi đã chuyển khoản"}</button>
              </>
            ) : null}
            {sel.status === "cho_xac_nhan" ? <p className="muted small" style={{ margin: 0 }}>Đã báo chuyển khoản. Đang chờ công ty xác nhận.</p> : null}
            {sel.status === "da_thanh_toan" ? <p className="small" style={{ margin: 0, color: "var(--s-done)" }}>Công ty đã nhận tiền. Cảm ơn bạn.</p> : null}
          </div>
        ) : null}
      </Sheet>
    </>
  );
}

type Cust = { id: string; full_name: string; building_code: string | null; room_code: string | null };

/** Nhân sự: tạo khoản thu, xác nhận đã nhận tiền */
export function StaffPayments() {
  const { toast } = useSession();
  const [rows, setRows] = useState<Bill[] | null>(null);
  const [filter, setFilter] = useState<Status | "all">("cho_xac_nhan");
  const [sel, setSel] = useState<Bill | null>(null);
  const [creating, setCreating] = useState(false);
  const bank = useBank(sel?.building_id);
  const load = useCallback(async () => {
    const { data } = await supabase.from("customer_bills").select("*").order("created_at", { ascending: false }).limit(300);
    const bills = (data as Bill[]) ?? [];
    const ids = [...new Set(bills.map((b) => b.customer_id))];
    const { data: ps } = ids.length ? await supabase.from("profiles").select("id,full_name,phone").in("id", ids) : { data: [] };
    const m = new Map(((ps as { id: string; full_name: string; phone: string | null }[]) ?? []).map((p) => [p.id, p]));
    setRows(bills.map((b) => ({ ...b, customer: m.get(b.customer_id) ?? null })));
  }, []);
  useEffect(() => { load(); }, [load]);
  // Mở thẳng một phiếu thu từ báo cáo (?xem=id)
  const [qs] = useSearchParams();
  useEffect(() => {
    const x = qs.get("xem");
    if (!x) return;
    (async () => {
      const { data } = await supabase.from("customer_bills").select("*").eq("id", x).maybeSingle();
      const b = data as Bill | null;
      if (!b) return;
      setFilter("all");
      const { data: p } = await supabase.from("profiles").select("full_name,phone").eq("id", b.customer_id).maybeSingle();
      setSel({ ...b, customer: (p as { full_name: string; phone: string | null } | null) ?? null });
    })();
  }, [qs.get("xem")]);   // eslint-disable-line react-hooks/exhaustive-deps

  async function act(b: Bill, a: "xac_nhan" | "tu_choi" | "huy") {
    const { error } = await supabase.rpc("cbill_set", { p_bill: b.id, p_action: a });
    if (error) { toast(error.message); return; }
    toast(a === "xac_nhan" ? "Đã xác nhận nhận tiền." : a === "tu_choi" ? "Đã trả về chưa thanh toán." : "Đã huỷ khoản."); setSel(null); load();
  }
  const list = (rows ?? []).filter((b) => filter === "all" ? true : b.status === filter);
  const waiting = (rows ?? []).filter((b) => b.status === "cho_xac_nhan").length;
  return (
    <>
      <TopBar title="Khoản thu khách (cũ)" />
      <main className="main stack">
        <div className="card" style={{ padding: 12 }}>
          <b>Mục này đã gộp vào chỗ khác</b>
          <p className="small" style={{ margin: "4px 0 0" }}>Tiền phòng, điện, nước, dịch vụ: hoá đơn tháng ở <Link to="/thu-chi-toa">Thu &amp; chi toà nhà</Link>. Tiền cọc: mở hợp đồng, bấm "Thu tiền cọc". Khoản phát sinh: tab Thu khác. Trang này chỉ còn để xem và xác nhận các khoản đã tạo trước đây.</p>
        </div>
        <div className="row" style={{ gap: 6 }}>
          {(["cho_xac_nhan", "chua_thanh_toan", "da_thanh_toan", "all"] as const).map((s) => (
            <button key={s} className={"btn sm " + (filter === s ? "" : "secondary")} onClick={() => setFilter(s)}>
              {s === "all" ? "Tất cả" : STATUS[s]}{s === "cho_xac_nhan" && waiting ? ` (${waiting})` : ""}
            </button>
          ))}
        </div>
        <p className="muted small" style={{ margin: 0 }}>Mã QR chuyển vào tài khoản của toà có khoản thu (cài ở trang toà → Tài khoản nhận tiền của toà).</p>
        {rows === null ? <div className="loading">Đang tải…</div> : list.length === 0 ? <Empty title="Không có khoản nào." />
          : list.map((b) => <BillRow key={b.id} b={b} who onClick={() => setSel(b)} />)}
      </main>
      <Sheet open={!!sel} onClose={() => setSel(null)} title={sel ? `${KIND[sel.kind]} ${monthLabel(sel.period)}` : ""}>
        {sel ? (
          <div className="stack">
            <p style={{ margin: 0 }}>{sel.customer?.full_name} · {sel.customer?.phone}</p>
            <p style={{ margin: 0 }}><b className="num">{vnd(sel.amount)}</b> · {STATUS[sel.status]}</p>
            <p className="muted small" style={{ margin: 0 }}>Nội dung chuyển khoản: <b>{sel.pay_code}</b>{sel.due_date ? ` · hạn ${dmy(sel.due_date)}` : ""}</p>
            {sel.status === "da_thanh_toan" && sel.txn_ref ? <p className="small" style={{ margin: 0 }}>Ngân hàng báo có · mã giao dịch <b className="num">{sel.txn_ref}</b></p> : null}
            {sel.note ? <p className="muted small" style={{ margin: 0 }}>Ghi chú: {sel.note}</p> : null}
            {sel.lines?.length ? (
              <div className="card" style={{ padding: 12 }}>
                {sel.lines.map((l, i) => (
                  <div key={i} style={{ marginBottom: 6 }}>
                    <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}><span>{l.label}</span><b className="num">{vnd(l.amount)}</b></div>
                    {l.detail ? <div className="muted small">{l.detail}</div> : null}
                  </div>
                ))}
              </div>
            ) : null}
            {sel.status === "chua_thanh_toan" && bank ? <PayQR bank={bank} amount={sel.amount} code={transferContent(sel)} maxLen={BANK_NOTE_MAX} toast={toast} note="Đưa mã này cho khách quét nếu khách chưa mở app." /> : null}
            {sel.reported_note ? <p className="small" style={{ margin: 0 }}>Khách ghi: {sel.reported_note}</p> : null}
            {sel.status === "chua_thanh_toan" || sel.status === "cho_xac_nhan" ? (
              <button className="btn block" onClick={() => act(sel, "xac_nhan")}>Đã nhận tiền</button>) : null}
            {sel.status === "cho_xac_nhan" ? <button className="btn secondary block" onClick={() => act(sel, "tu_choi")}>Chưa thấy tiền</button> : null}
            {sel.status !== "da_thanh_toan" && sel.status !== "huy" ? <button className="btn ghost block" onClick={() => act(sel, "huy")}>Huỷ khoản này</button> : null}
          </div>
        ) : null}
      </Sheet>
      <CreateBill open={creating} onClose={() => setCreating(false)} onDone={() => { setCreating(false); load(); }} />
    </>
  );
}

function CreateBill({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => void }) {
  const { toast } = useSession();
  const [custs, setCusts] = useState<Cust[]>([]);
  const [cid, setCid] = useState("");
  const [kind, setKind] = useState<Kind>("tien_phong");
  const [month, setMonth] = useState(todayVN().slice(0, 7));
  const [amount, setAmount] = useState("");
  const [due, setDue] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    supabase.rpc("customers_list").then(({ data }) => setCusts(((data as Cust[]) ?? [])));
  }, [open]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    const amt = parseMoney(amount);
    if (!cid) { toast("Chọn khách hàng."); return; }
    if (!amt || amt <= 0) { toast("Nhập số tiền hợp lệ."); return; }
    setBusy(true);
    const { error } = await supabase.rpc("cbill_create", {
      p_customer: cid, p_kind: kind, p_period: kind === "tien_coc" ? null : month + "-01", p_amount: amt, p_due: due || null, p_note: note,
    });
    setBusy(false);
    if (error) { toast(error.message); return; }
    toast("Đã tạo khoản thu, khách nhận được thông báo."); setAmount(""); setNote(""); onDone();
  }
  return (
    <Sheet open={open} onClose={onClose} title="Tạo khoản thu cho khách">
      <form className="stack" onSubmit={submit}>
        <label className="field"><span>Khách hàng *</span>
          <select className="input" value={cid} onChange={(e) => setCid(e.target.value)} required>
            <option value="">Chọn khách…</option>
            {custs.map((c) => <option key={c.id} value={c.id}>{c.full_name}{c.room_code ? ` · ${c.building_code} P.${c.room_code}` : ""}</option>)}
          </select></label>
        <label className="field"><span>Loại khoản *</span>
          <select className="input" value={kind} onChange={(e) => setKind(e.target.value as Kind)}>
            {(Object.keys(KIND) as Kind[]).map((k) => <option key={k} value={k}>{KIND[k]}</option>)}
          </select></label>
        {kind !== "tien_coc" ? <label className="field"><span>Tháng</span><input className="input" type="month" value={month} onChange={(e) => setMonth(e.target.value)} /></label> : null}
        <label className="field"><span>Số tiền * (vd 6tr, 450k, 1.250.000)</span><input className="input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} required /></label>
        <label className="field"><span>Hạn thanh toán</span><input className="input" type="date" value={due} onChange={(e) => setDue(e.target.value)} /></label>
        <label className="field"><span>Ghi chú (vd: số điện 120 kWh)</span><input className="input" value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <button className="btn block" disabled={busy}>{busy ? "Đang tạo…" : "Tạo khoản thu"}</button>
      </form>
    </Sheet>
  );
}

