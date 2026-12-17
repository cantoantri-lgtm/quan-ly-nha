import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { friendlyError, supabase } from "../lib/supabase";
import { useSession } from "../lib/session";
import { ddmmyyyy, todayVN, type DateRange, rangeLabel } from "../lib/dates";
import { parseMoney, vnd } from "../lib/money";
import { Combo, Empty, Sheet, TopBar } from "../components/ui";
import "../office.css";
import { EXP_COLS, EXPENSE_CATS, expenseOptions, isAccrued, PAY_SOURCE, payWho, saveExpense, SETTLE_LABEL,
  type Expense, type PaySource, type SettleStatus } from "../lib/expense";

/** Chi phí toà (trang quản lý toà): Sale / nhân sự phụ trách toà ghi khoản mình tự ứng tiền chi cho toà.
 *  Lập ĐNTT hoặc tạm ứng thì chọn các khoản này; kế toán chi xong → "Đã quyết toán" (SQL 091). */
type Filter = "all" | SettleStatus;
const FILTERS: [Filter, string][] = [["all", "Tất cả"], ["chua_quyet_toan", "Chưa quyết toán"], ["cho_quyet_toan", "Chờ quyết toán"], ["cho_xac_nhan", "Chờ kế toán xác nhận"], ["da_quyet_toan", "Đã quyết toán"]];
const ym = (iso: string) => iso.slice(0, 7);
const shiftMonth = (m: string, n: number) => { const d = new Date(Number(m.slice(0, 4)), Number(m.slice(5, 7)) - 1 + n, 1); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`; };
const COLOR: Record<SettleStatus, string> = { chua_quyet_toan: "var(--danger)", cho_quyet_toan: "var(--today)", da_quyet_toan: "var(--s-done)", cho_xac_nhan: "var(--s-doing)" };

/** Dùng làm trang riêng (/toa/:id/chi-phi) hoặc nhúng trong "Thu & chi toà nhà" (embedded) */
export default function BuildingExpenses({ buildingId, embedded, range }: { buildingId?: string; embedded?: boolean; range?: DateRange } = {}) {
  const params = useParams();
  const id = buildingId ?? params.id ?? "";
  const { buildings, profile, people, isManager, isAccountant, isSupervisor, myBuildingIds, toast } = useSession();
  const payer = isManager || isAccountant;
  // Ghi "Chưa chi tiền" được: Quản lý, Kế toán, Giám sát của toà (giống expense_save, SQL 173)
  // SQL 179: người phụ trách toà (sale, sale admin) chọn được cả 3 hình thức; "Công ty trả" của họ chờ kế toán xác nhận
  const canAccrue = payer || isSupervisor || myBuildingIds.includes(id);
  const b = buildings.find((x: { id: string }) => x.id === id);
  const [month, setMonth] = useState(() => ym(todayVN()));
  const [rows, setRows] = useState<Expense[] | null>(null);
  const [f, setF] = useState<Filter>("all");
  const [edit, setEdit] = useState<Expense | null | "new">(null);
  const [view, setView] = useState<Expense | null>(null);
  // Mở thẳng một khoản chi từ báo cáo (?xem=id)
  const [qs] = useSearchParams();
  useEffect(() => {
    const x = qs.get("xem");
    if (!x || range) return;
    supabase.from("building_expenses").select(EXP_COLS).eq("id", x).maybeSingle().then(({ data }) => {
      const e = data as Expense | null;
      if (e) { setMonth(ym(e.spent_on)); setView({ ...e, amount: Number(e.amount) }); }
    });
  }, [qs.get("xem")]);   // eslint-disable-line react-hooks/exhaustive-deps
  const name = (u: string | null) => (u ? people.find((p: { id: string }) => p.id === u)?.full_name ?? "—" : "Công ty");

  const load = useCallback(async () => {
    const start = range?.from ?? `${month}-01`;
    let q = supabase.from("building_expenses").select(EXP_COLS).eq("building_id", id).gte("spent_on", start);
    q = range ? q.lte("spent_on", range.to) : q.lt("spent_on", `${shiftMonth(month, 1)}-01`);
    const { data, error } = await q.order("spent_on", { ascending: false }).order("created_at", { ascending: false });
    if (error) toast(friendlyError(error));
    setRows(((data as Expense[]) ?? []).map((e) => ({ ...e, amount: Number(e.amount) })));
  }, [id, month, toast, range?.from, range?.to]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);

  const shown = useMemo(() => (rows ?? []).filter((r) => f === "all" || r.settle_status === f), [rows, f]);
  const sum = (s?: SettleStatus) => (rows ?? []).filter((r) => !s || (r.settle_status === s && !isAccrued(r))).reduce((t, r) => t + r.amount, 0);
  const accrued = (rows ?? []).filter(isAccrued).reduce((t, r) => t + r.amount, 0);
  const mineOpen = (rows ?? []).filter((r) => r.paid_by === profile?.id && r.settle_status === "chua_quyet_toan");

  async function del(e: Expense) {
    if (!window.confirm(`Xoá khoản chi ${vnd(e.amount)} (${e.category})?`)) return;
    const { error } = await supabase.rpc("expense_delete", { p_id: e.id });
    if (error) toast(friendlyError(error)); else { toast("Đã xoá."); load(); }
  }

  const Wrap = embedded ? "div" : "main";
  return (
    <>
      {embedded ? null : <TopBar title={`Chi phí toà · ${b?.code ?? ""}`} back action={<button className="btn sm" onClick={() => setEdit("new")}>+ Ghi chi</button>} />}
      <Wrap className={embedded ? "stack" : "main stack"}>
        {embedded ? <button className="btn" onClick={() => setEdit("new")}>+ Ghi khoản chi</button> : null}
        <p className="muted small" style={{ margin: 0 }}>
          Ghi các khoản bạn tự ứng tiền chi cho toà (rác, sửa chữa, mua đồ…). Khi lập đề nghị thanh toán hoặc tạm ứng, chọn các khoản này để công ty hoàn tiền.
          Kế toán chi xong thì khoản chuyển sang "Đã quyết toán".
        </p>
        {range ? null : (
          <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}>
            <button className="btn ghost sm" onClick={() => setMonth(shiftMonth(month, -1))}>‹ Tháng trước</button>
            <b>Tháng {month.slice(5, 7)}/{month.slice(0, 4)}</b>
            <button className="btn ghost sm" onClick={() => setMonth(shiftMonth(month, 1))}>Tháng sau ›</button>
          </div>
        )}
        <div className="rpt-kpis" style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0,1fr))", gap: 8 }}>
          <div className="card" style={{ padding: 10 }}><b className="num">{vnd(sum())}</b><br /><small className="muted">{range ? `Tổng chi ${rangeLabel(range)}` : "Tổng chi tháng"}</small></div>
          <div className="card" style={{ padding: 10 }}><b className="num" style={{ color: sum("chua_quyet_toan") ? "var(--danger)" : undefined }}>{vnd(sum("chua_quyet_toan") + sum("cho_quyet_toan"))}</b><br /><small className="muted">Nhân viên đang ứng, chưa hoàn</small></div>
          {accrued ? <div className="card" style={{ padding: 10, gridColumn: "1 / -1" }}><b className="num" style={{ color: "var(--today)" }}>{vnd(accrued)}</b><br /><small className="muted">Chưa chi tiền, tạm ghi nhận chi phí</small></div> : null}
        </div>
        {mineOpen.length ? (
          <div className="card row" style={{ padding: 10, justifyContent: "space-between" }}>
            <span className="small">Bạn có {mineOpen.length} khoản chưa quyết toán, {vnd(mineOpen.reduce((t, r) => t + r.amount, 0))}.</span>
            <Link className="btn sm" to="/van-phong/moi/thanh_toan?chi=1">Lập đề nghị thanh toán</Link>
          </div>
        ) : null}
        <div className="chips" role="group" aria-label="Lọc theo quyết toán">
          {FILTERS.map(([k, t]) => <button key={k} className="chip" aria-pressed={f === k} onClick={() => setF(k)}>{t}</button>)}
        </div>
        {rows === null ? <div className="loading">Đang tải…</div> : shown.length === 0 ? <Empty title="Chưa có khoản chi nào." /> : (
          <div className="card dn-grid cash-grid">
            <table>
              <thead><tr><th>#</th><th>Ngày chi</th><th>Khoản chi</th><th>Nội dung</th><th>Người ứng / hình thức</th><th className="r">Số tiền</th><th>Quyết toán</th><th aria-label="Thao tác"></th></tr></thead>
              <tbody>
                {[...shown].sort((a, b) => a.spent_on.localeCompare(b.spent_on) || a.created_at.localeCompare(b.created_at)).map((e, i) => {
                  const mine = e.paid_by === profile?.id;
                  const canEdit = (e.settle_status === "chua_quyet_toan" && (mine || payer)) || (e.settle_status === "cho_xac_nhan" && (payer || e.created_by === profile?.id));
                  return (
                    <tr key={e.id}>
                      <td className="num c-no">{i + 1}</td>
                      <td className="num c-date" style={{ whiteSpace: "nowrap" }}>{ddmmyyyy(e.spent_on)}</td>
                      <td className="c-cat">{e.category}</td>
                      <td className="c-note">{e.note || <span className="muted">—</span>}</td>
                      <td className="c-who" data-label="Người ứng">{payWho(e, name)}</td>
                      <td className="r num c-amt"><b>{vnd(e.amount)}</b></td>
                      <td className="c-st"><span style={{ color: isAccrued(e) ? "var(--today)" : COLOR[e.settle_status], fontWeight: 600, whiteSpace: "nowrap" }}>{isAccrued(e) ? "Chưa chi tiền" : SETTLE_LABEL[e.settle_status]}</span>
                        {e.request_id ? <><br /><Link to={`/van-phong/${e.request_id}`}>Xem đề nghị</Link></> : null}</td>
                      <td className="cash-acts c-act">
                        <button className="btn ghost sm" onClick={() => setView(e)}>Xem</button>
                        {canEdit ? <><button className="btn ghost sm" onClick={() => setEdit(e)}>Sửa</button>
                          <button className="btn ghost sm danger-text" onClick={() => del(e)}>Xoá</button></> : null}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot><tr><td colSpan={5} className="c-cat"><b>Cộng {shown.length} khoản</b></td><td className="r num c-amt"><b>{vnd(shown.reduce((t, e) => t + e.amount, 0))}</b></td><td colSpan={2} className="c-empty"></td></tr></tfoot>
            </table>
          </div>
        )}
        <p className="muted small" style={{ margin: 0 }}>Sửa, xoá được khi khoản chưa quyết toán (người ghi hoặc Quản lý, Kế toán). Khoản đã đưa vào đề nghị thanh toán thì xem ở đề nghị.</p>
      </Wrap>
      <ExpenseSheet open={edit !== null} item={edit === "new" ? null : edit} buildingId={id} payer={payer} canAccrue={canAccrue}
        onClose={() => setEdit(null)} onDone={() => { setEdit(null); load(); }} />
      <Sheet open={!!view} onClose={() => setView(null)} title="Chi tiết khoản chi">
        {view ? (
          <div className="stack">
            <dl className="kv" style={{ margin: 0 }}>
              <dt>Ngày chi</dt><dd className="num">{ddmmyyyy(view.spent_on)}</dd>
              <dt>Khoản chi</dt><dd>{view.category}</dd>
              <dt>Số tiền</dt><dd className="num"><b>{vnd(view.amount)}</b></dd>
              <dt>Nội dung</dt><dd style={{ whiteSpace: "pre-wrap" }}>{view.note || "—"}</dd>
              <dt>Hình thức</dt><dd>{view.pay_source === "nhan_vien" ? `Nhân viên ứng: ${name(view.paid_by)}` : PAY_SOURCE[view.pay_source]}</dd>
              <dt>Quyết toán</dt><dd style={{ color: COLOR[view.settle_status], fontWeight: 600 }}>{SETTLE_LABEL[view.settle_status]}{view.settled_at ? ` · ${ddmmyyyy(view.settled_at.slice(0, 10))}` : ""}</dd>
              {view.settle_note ? <><dt>Ghi chú quyết toán</dt><dd>{view.settle_note}</dd></> : null}
              <dt>Ghi lúc</dt><dd className="num">{new Date(view.created_at).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" })}</dd>
            </dl>
            {view.request_id ? <Link className="btn secondary" to={`/van-phong/${view.request_id}`}>Xem đề nghị thanh toán</Link> : null}
            {view.settle_status === "cho_xac_nhan" && payer ? (
              <button className="btn" onClick={async () => {
                const { error } = await supabase.rpc("expense_confirm", { p_id: view.id });
                if (error) { toast(friendlyError(error)); return; }
                toast("Đã xác nhận công ty đã trả."); setView(null); load();
              }}>Xác nhận công ty đã trả</button>
            ) : null}
            {(view.settle_status === "chua_quyet_toan" && (view.paid_by === profile?.id || payer)) || (view.settle_status === "cho_xac_nhan" && (payer || view.created_by === profile?.id)) ? (
              <div className="row"><button className="btn secondary" onClick={() => { setEdit(view); setView(null); }}>Sửa</button>
                <button className="btn ghost danger-text" onClick={() => { const v = view; setView(null); del(v); }}>Xoá</button></div>
            ) : null}
          </div>
        ) : null}
      </Sheet>
    </>
  );
}

function ExpenseSheet({ open, item, buildingId, payer, canAccrue, onClose, onDone }: {
  open: boolean; item: Expense | null; buildingId: string; payer: boolean; canAccrue: boolean; onClose: () => void; onDone: () => void;
}) {
  const { toast } = useSession();
  const [d, setD] = useState(todayVN());
  const [cat, setCat] = useState<string>("Khác");
  const [amt, setAmt] = useState("");
  const [note, setNote] = useState("");
  const [src, setSrc] = useState<PaySource>("nhan_vien");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setD(item?.spent_on ?? todayVN()); setCat(item?.category ?? "Khác"); setAmt(item ? String(item.amount) : "");
    setNote(item?.note ?? ""); setSrc(item?.pay_source ?? "nhan_vien");
  }, [open, item]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    const a = parseMoney(amt);
    if (!a || a <= 0) { toast("Nhập số tiền chi."); return; }
    setBusy(true);
    try {
      await saveExpense({ id: item?.id, building: buildingId, date: d, category: cat, amount: a, note, source: src });
      toast(item ? "Đã sửa khoản chi." : "Đã ghi khoản chi."); onDone();
    } catch (ex) { toast((ex as Error).message); }
    setBusy(false);
  }
  const srcOpts = Object.fromEntries(Object.entries(PAY_SOURCE).filter(([k]) =>
    k === "nhan_vien" || k === src || ((k === "cong_ty" || k === "chua_chi") && canAccrue))) as Record<PaySource, string>;
  const catOpts = (EXPENSE_CATS as readonly string[]).includes(cat) ? expenseOptions : [...expenseOptions, [cat, cat] as const];
  return (
    <Sheet open={open} onClose={onClose} title={item ? "Sửa khoản chi" : "Ghi khoản chi toà"}>
      <form className="stack" onSubmit={submit}>
        <div className="row" style={{ flexWrap: "nowrap", gap: 8 }}>
          <label className="field" style={{ flex: 1 }}><span>Ngày chi</span><input id="ex-d" className="input" type="date" value={d} max={todayVN()} onChange={(e) => setD(e.target.value)} /></label>
          <label className="field" style={{ flex: 1 }}><span>Khoản chi</span><Combo id="ex-cat" value={cat} options={catOpts} onChange={setCat} label="Khoản chi" /></label>
        </div>
        <label className="field"><span>Số tiền (đ) *</span><input id="ex-amt" className="input num" inputMode="decimal" value={amt} onChange={(e) => setAmt(e.target.value)} required /></label>
        <label className="field"><span>Nội dung</span><input id="ex-note" className="input" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} placeholder="VD: Đổ rác tháng 11, thay bóng đèn hành lang" /></label>
        {cat === "Tiền thuê nhà" ? <small className="muted">Tiền thuê theo hợp đồng tự vào sổ từ mục Chi phí &amp; thuê nhà. Nhập tay khoản này thì sổ và báo cáo dùng số nhập tay cho tháng đó, bỏ số tự động (không tính hai lần).</small> : null}
        {/* Hình thức chi: mọi người đều thấy; lựa chọn theo quyền (Công ty trả: Quản lý / Kế toán; Chưa chi tiền: thêm Giám sát toà) */}
        {!item || item.settle_status === "chua_quyet_toan" || item.settle_status === "cho_xac_nhan" ? (
          <label className="field"><span>Hình thức chi tiền</span><Combo id="ex-src" value={src} options={srcOpts} onChange={setSrc} label="Hình thức chi tiền" />
            <small className="muted">{src === "cong_ty" ? (payer ? "Công ty đã trả: ghi luôn là Đã quyết toán." : "Công ty đã trả thẳng cho nhà cung cấp: khoản ở trạng thái Chờ kế toán xác nhận, kế toán xác nhận xong mới là Đã quyết toán.")
              : src === "chua_chi" ? "Tính vào chi phí của toà trong tháng, chưa tính vào dòng tiền. Khi trả tiền thật, sửa khoản này và đổi hình thức."
              : "Người ghi là người ứng tiền, chờ quyết toán qua đề nghị thanh toán hoặc tạm ứng."}
</small></label>
        ) : null}
        <button className="btn block" disabled={busy}>{busy ? "Đang lưu…" : "Lưu"}</button>
      </form>
    </Sheet>
  );
}
