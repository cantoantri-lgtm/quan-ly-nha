import { useCallback, useEffect, useState } from "react";
import { friendlyError, supabase } from "../lib/supabase";
import { useSession } from "../lib/session";
import { parseMoney, vnd } from "../lib/money";
import { ddmmyyyy, todayVN } from "../lib/dates";
import { fileUrls, type StoredFile } from "../lib/files";
import { buildingBank, NO_BANK_MSG, type PaySettings } from "../lib/vietqr";
import { Combo, Sheet } from "./ui";
import ElecStartField, { emptyElecStart, type ElecStart } from "./ElecStartField";
import FileGallery from "./FileGallery";
import PayQR from "./PayQR";
import "../office.css";
import "../lease.css";

/* Bảng "Trả phòng" 3 bước (SQL 135, quy trình QT-NP-01). Mở khi đổi phòng "Đang cho thuê" sang trạng thái khác,
   hoặc bấm "Trả phòng" trong hợp đồng. Hợp đồng chuyển "Đã kết thúc", phòng về "Trống" khi đã quyết toán xong
   (khách phải trả thêm thì thu đủ qua mã QR trước). Tiền hoàn cọc do Kế toán chuyển, Quản lý / Giám sát bấm "Đã hoàn cọc". */

const STEPS = ["Hiện trạng", "Quyết toán", "Trả phòng"] as const;
const MIN_PHOTOS = 3;
type K = "hoa_don" | "dien" | "nuoc" | "phong" | "dich_vu" | "hu_hong" | "ve_sinh" | "khac";
const KINDS: Record<Exclude<K, "hoa_don">, string> = {
  dien: "Tiền điện", nuoc: "Tiền nước", phong: "Tiền phòng", dich_vu: "Phí dịch vụ", hu_hong: "Hư hỏng, mất đồ", ve_sinh: "Vệ sinh", khac: "Khoản khác",
};
type Line = { key: string; k: K; label: string; amount: string; invoice_id?: string };
type SavedLine = { k: K; label: string; amount: number; invoice_id?: string };
type Checkout = {
  checkout_date: string; note: string; elec_end: number | null; lines: SavedLine[]; deposit: number; charges: number; refund: number; extra: number;
  bill_id: string | null; settled_at: string | null; done_at: string | null;
};
type Bill = { id: string; pay_code: string; amount: number; status: string; note: string | null };
type Quote = {
  rent_mode: "thang" | "dem"; room_code: string; start_date: string; deposit: number; deposit_amount: number; deposit_status: string;
  elec_start: number | null; elec_from: number | null; elec_from_period: string | null; elec_price: number | null;
  unpaid: { id: string; period: string; amount: number }[]; checkout: Checkout | null; bill: Bill | null; check: string | null;
  /** SQL 179: tháng trả phòng đã thu đủ tháng → tiền khách đóng dư theo số ngày ở (sale tự xử lý khi cấn trừ cọc) */
  thu_du?: number;
};

const fmt = (n: number) => new Intl.NumberFormat("vi-VN").format(n);
const kwh = (n: number) => new Intl.NumberFormat("vi-VN", { maximumFractionDigits: 1 }).format(n);
const mmyyyy = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
let seq = 0;
const newLine = (k: K, label = "", amount = "", invoice_id?: string): Line => ({ key: `l${++seq}`, k, label, amount, invoice_id });
const toNum = (s: string) => { const t = s.trim().replace(/\s/g, "").replace(",", "."); return t === "" ? null : Number(t); };

export default function CheckoutWizard({ buildingId, roomId, contractId, roomCode, onClose, onDone }: {
  buildingId: string; roomId?: string; contractId?: string | null; roomCode: string; onClose: () => void; onDone: (msg: string) => void;
}) {
  const { toast } = useSession();
  const [cid, setCid] = useState<string | null>(contractId ?? null);
  const [q, setQ] = useState<Quote | null>(null);
  const [info, setInfo] = useState<{ tenant: string; handover: string | null } | null>(null);
  const [loading, setLoading] = useState(true);
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // Bước 1
  const [date, setDate] = useState(todayVN());
  const [note, setNote] = useState("");
  const [elec, setElec] = useState<ElecStart>(emptyElecStart);
  const [nPhoto, setNPhoto] = useState(0);
  const [nBB, setNBB] = useState(0);
  // Bước 2
  const [lines, setLines] = useState<Line[]>([]);
  const [bank, setBank] = useState<PaySettings | null | undefined>(undefined);

  const load = useCallback(async (id: string, jump = false) => {
    const [r, c] = await Promise.all([
      supabase.rpc("checkout_quote", { p_contract: id }),
      supabase.from("contracts").select("handover_note,tenants(full_name)").eq("id", id).single(),
    ]);
    if (r.error) { setErr(friendlyError(r.error)); setLoading(false); return; }
    const d = r.data as Quote;
    setQ(d);
    const ci = c.data as unknown as { handover_note: string | null; tenants: { full_name: string } | null } | null;
    setInfo({ tenant: ci?.tenants?.full_name ?? "", handover: ci?.handover_note ?? null });
    const k = d.checkout;
    if (k) { setDate(k.checkout_date); setNote(k.note); }
    setLines(k?.settled_at ? k.lines.map((l) => newLine(l.k, l.label, fmt(l.amount), l.invoice_id)) : suggest(d));
    if (jump) setStep(!k || d.check ? 0 : !k.settled_at || (k.extra > 0 && d.bill?.status !== "da_thanh_toan") ? 1 : 2);
    setLoading(false);
  }, []);

  useEffect(() => {
    (async () => {
      let id = contractId ?? null;
      if (!id && roomId) {
        const { data } = await supabase.from("contracts").select("id").eq("room_id", roomId).eq("status", "hieu_luc").limit(1).maybeSingle();
        id = (data as { id: string } | null)?.id ?? null;
      }
      if (!id) { setErr("Phòng không có hợp đồng hiệu lực."); setLoading(false); return; }
      setCid(id); await load(id, true);
    })();
    buildingBank(buildingId).then(setBank);
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  /** Gợi ý khoản phát sinh: hoá đơn chưa thu + tiền điện từ số đã tính gần nhất đến số lúc trả */
  function suggest(d: Quote, end?: number | null): Line[] {
    const out = d.unpaid.map((u) => newLine("hoa_don", `Hoá đơn tháng ${mmyyyy(u.period)}`, fmt(Number(u.amount)), u.id));
    const e = end ?? d.checkout?.elec_end ?? null;
    if (d.rent_mode === "thang" && e != null && d.elec_from != null && d.elec_price && e > d.elec_from) {
      const used = Math.floor(Number(e)) - Math.floor(Number(d.elec_from));   // bỏ số lẻ (SQL 138)
      out.push(newLine("dien", `Tiền điện ${kwh(Number(d.elec_from))} → ${kwh(Number(e))} (${kwh(used)} kWh × ${fmt(Number(d.elec_price))})`, fmt(Math.round(used * Number(d.elec_price)))));
    }
    return out;
  }

  /* ---------- Bước 1: hiện trạng, biên bản, số điện ---------- */
  async function saveStep1() {
    if (!q || !cid) return;
    if (nPhoto < MIN_PHOTOS) return setErr(`Chụp ít nhất ${MIN_PHOTOS} ảnh hiện trạng phòng lúc trả (đang có ${nPhoto}).`);
    if (nBB < 1) return setErr("Chụp ảnh biên bản bàn giao quyết toán đã có chữ ký 2 bên.");
    if (!note.trim()) return setErr("Ghi chú hiện trạng phòng lúc trả.");
    let meter: Record<string, unknown> | null = null;
    if (elec.photo || elec.reading.trim()) {
      if (!elec.photo) return setErr("Chụp ảnh đồng hồ điện lúc trả phòng.");
      const n = toNum(elec.reading);
      if (n == null || Number.isNaN(n) || n < 0) return setErr("Nhập số điện lúc trả phòng.");
      const p = elec.photo;
      meter = { reading: n, path: p.path, store: p.store, thumb: p.thumb, lat: p.geo?.lat ?? null, lng: p.geo?.lng ?? null, accuracy: p.geo?.accuracy ?? null, taken_at: p.takenAt };
    } else if (q.rent_mode === "thang" && q.checkout?.elec_end == null) {
      return setErr("Chụp ảnh đồng hồ điện và nhập số điện lúc trả phòng.");
    }
    setBusy(true); setErr(null);
    const { error } = await supabase.rpc("checkout_save", { p_contract: cid, p_date: date, p_note: note.trim(), p_meter: meter });
    if (error) { setBusy(false); return setErr(friendlyError(error)); }
    setElec(emptyElecStart);
    await load(cid);   // đổi số điện thì SQL bỏ xác nhận quyết toán cũ, dòng tiền điện được gợi ý lại
    setBusy(false); setStep(1);
  }

  /* ---------- Bước 2: quyết toán ---------- */
  const parsed = lines.map((l) => ({ ...l, n: parseMoney(l.amount) }));
  const charges = parsed.reduce((s, l) => s + (l.n ?? 0), 0);
  const deposit = Number(q?.deposit ?? 0);
  const refund = Math.max(deposit - charges, 0);
  const extra = Math.max(charges - deposit, 0);
  const k = q?.checkout ?? null;
  const bill = q?.bill ?? null;
  const paid = bill?.status === "da_thanh_toan";
  const sendLines = parsed.map((l) => (l.k === "hoa_don" ? { k: l.k, invoice_id: l.invoice_id } : { k: l.k, label: l.label.trim(), amount: Math.round(l.n ?? 0) }));
  const dirty = !k?.settled_at || JSON.stringify(k.lines.map((l) => [l.k, l.k === "hoa_don" ? l.invoice_id : l.label, Math.round(Number(l.amount))]))
    !== JSON.stringify(parsed.map((l) => [l.k, l.k === "hoa_don" ? l.invoice_id : l.label.trim(), Math.round(l.n ?? 0)]));

  async function settle() {
    const bad = parsed.find((l) => l.n == null || l.n <= 0);
    if (bad) return setErr(`Khoản "${bad.label || KINDS[bad.k as Exclude<K, "hoa_don">] || "chưa đặt tên"}": nhập số tiền lớn hơn 0.`);
    const msg = extra > 0
      ? `Khách trả thêm ${vnd(extra)} (phát sinh ${vnd(charges)}, đã trừ cọc ${vnd(deposit)}). Lập mã QR thu tiền?`
      : `Xác nhận hoàn cọc cho khách ${vnd(refund)} (cọc ${vnd(deposit)} − phát sinh ${vnd(charges)})?`;
    if (!window.confirm(msg)) return;
    setBusy(true); setErr(null);
    const { error } = await supabase.rpc("checkout_settle", { p_contract: cid, p_lines: sendLines });
    if (error) { setBusy(false); return setErr(friendlyError(error)); }
    await load(cid!);
    setBusy(false);
  }
  async function confirmPaid() {
    if (!bill) return;
    if (!window.confirm(`Xác nhận đã nhận đủ ${vnd(Number(bill.amount))} của phòng ${roomCode}? Phòng sẽ trả và chuyển Trống.`)) return;
    setBusy(true);
    const { error } = await supabase.rpc("cbill_set", { p_bill: bill.id, p_action: "xac_nhan" });
    if (error) { setBusy(false); return setErr(friendlyError(error)); }
    await afterPaid();
    setBusy(false);
  }
  // Thu đủ tiền thêm → app tự hoàn tất trả phòng (SQL tg_cbills_checkout_paid)
  async function afterPaid() {
    const { data } = await supabase.from("contracts").select("status").eq("id", cid!).single();
    if ((data as { status: string } | null)?.status === "da_ket_thuc") { onDone(`Đã thu đủ. Phòng ${roomCode} đã trả, chuyển Trống.`); return; }
    const b = await supabase.from("customer_bills").select("note").eq("id", bill!.id).maybeSingle();
    const n = (b.data as { note: string | null } | null)?.note ?? "";
    setErr(`Đã nhận tiền nhưng chưa trả phòng được${n.includes("chưa trả phòng:") ? `: ${n.split("chưa trả phòng:").pop()?.trim()}` : ""}. Quản lý đã được báo.`);
    await load(cid!);
  }
  useEffect(() => {
    if (step !== 1 || !bill || paid || !cid) return;
    const t = window.setInterval(async () => {
      const { data } = await supabase.from("customer_bills").select("status").eq("id", bill.id).maybeSingle();
      if ((data as { status: string } | null)?.status === "da_thanh_toan") { window.clearInterval(t); await afterPaid(); }
    }, 5000);
    return () => window.clearInterval(t);
  }, [step, bill, paid, cid]);   // eslint-disable-line react-hooks/exhaustive-deps

  /* ---------- Bước 3: trả phòng ---------- */
  async function finish() {
    if (!window.confirm(`Trả phòng ${roomCode}? Hợp đồng kết thúc ngày ${ddmmyyyy(k!.checkout_date)}, phòng chuyển Trống.`)) return;
    setBusy(true); setErr(null);
    const { data, error } = await supabase.rpc("checkout_finish", { p_contract: cid });
    setBusy(false);
    if (error) return setErr(friendlyError(error));
    const r = data as { refund: number };
    onDone(`Phòng ${roomCode} đã trả, chuyển Trống.${Number(r.refund) > 0 ? ` Hoàn cọc ${vnd(Number(r.refund))} trong hạn hợp đồng.` : ""}`);
  }

  const step1Ok = !!k && !q?.check;
  const step2Ok = step1Ok && !!k?.settled_at && !dirty && (Number(k?.extra ?? 0) === 0 || paid);
  const reach = (i: number) => i === 0 || (i === 1 && step1Ok) || (i === 2 && step2Ok);
  const depWarn = q && q.deposit === 0 && q.deposit_amount > 0;

  return (
    <Sheet open onClose={onClose} title={`Trả phòng ${roomCode}`}>
      {loading ? <div className="loading">Đang mở hồ sơ…</div> : !q || !cid ? (
        err ? <div className="error-box" role="alert">{err}</div> : null
      ) : (
        <div className="stack lease">
          <ol className="lease-steps n3" aria-label="Các bước">
            {STEPS.map((s, i) => (
              <li key={s} aria-current={step === i ? "step" : undefined} className={i < step ? "done" : ""}>
                <button type="button" disabled={busy || !reach(i) || i === step} onClick={() => { setErr(null); setStep(i); }}><b>{i + 1}</b><span>{s}</span></button>
              </li>
            ))}
          </ol>
          <p className="muted small lease-note">{info?.tenant ? `${info.tenant} · ` : ""}thuê từ {ddmmyyyy(q.start_date)}. Phòng chuyển "Trống" khi đã quyết toán xong và thu đủ tiền khách trả thêm (nếu có).</p>

          {step === 0 ? (
            <section className="stack" aria-label="Hiện trạng phòng lúc trả">
              <label className="field"><span>Ngày trả phòng *</span>
                <input className="input" type="date" value={date} min={q.start_date} max={todayVN()} onChange={(e) => setDate(e.target.value)} /></label>
              {info?.handover ? (
                <details className="card lease-saved">
                  <summary className="small"><b>Hiện trạng lúc nhận phòng</b> (để đối chiếu)</summary>
                  <p className="small" style={{ whiteSpace: "pre-wrap", margin: 0 }}>{info.handover}</p>
                </details>
              ) : null}
              <FileGallery owner={{ kind: "tra_phong", buildingId, contractId: cid }} title={`Ảnh hiện trạng phòng lúc trả * (ít nhất ${MIN_PHOTOS})`}
                hint="Chụp toàn cảnh, nội thất, tủ lạnh, nhà vệ sinh và chỗ hư hỏng nếu có. Phòng phải sạch, không còn rác. Ảnh được giữ làm bằng chứng trừ cọc."
                canUpload canDelete pdf={false} hideLabel="bien_ban" onCount={setNPhoto} />
              <FileGallery owner={{ kind: "tra_phong", buildingId, contractId: cid }} title="Ảnh biên bản bàn giao quyết toán * (có chữ ký 2 bên)"
                hint="Biên bản BM-NP-04: hiện trạng, số điện, chìa khoá / vân tay đã thu lại, khoản trừ cọc." canUpload canDelete onlyLabel="bien_ban" onCount={setNBB} />
              <label className="field"><span>Hiện trạng phòng lúc trả *</span>
                <textarea className="input" rows={4} value={note} onChange={(e) => setNote(e.target.value)}
                  placeholder={"VD: Phòng sạch, tủ lạnh đã dọn. Rèm rách 1 góc.\nĐã thu lại 2 chìa phòng, 1 thẻ từ, đã xoá vân tay."} /></label>
              {q.rent_mode === "thang" ? (
                <>
                  {k?.elec_end != null ? <div className="ok-box small">Số điện lúc trả đã lưu: <b>{kwh(Number(k.elec_end))}</b> kWh. Chụp lại nếu cần sửa.</div> : null}
                  <ElecStartField buildingId={buildingId} value={elec} onChange={setElec} idPrefix="co-e" when="trả phòng"
                    help={`Số điện đã tính tiền gần nhất: ${q.elec_from != null ? `${kwh(Number(q.elec_from))} kWh${q.elec_from_period ? ` (kỳ ${mmyyyy(q.elec_from_period)})` : " (lúc nhận phòng)"}` : "chưa có"}.`} />
                </>
              ) : null}
            </section>
          ) : null}

          {step === 1 ? (
            <section className="stack" aria-label="Quyết toán">
              {depWarn ? <div className="error-box small">Tiền cọc {vnd(q.deposit_amount)} chưa ghi nhận đã thu nên không trừ vào quyết toán. Kiểm tra lại với Kế toán.</div> : null}
              {Number(q.thu_du ?? 0) > 0 ? <div className="inv-lock small">Hoá đơn tháng trả phòng đã thu đủ tháng. Tính theo số ngày ở, khách đã đóng dư <b>{vnd(Number(q.thu_du))}</b> (tiền phòng, dịch vụ, xe). Sale tự cấn trừ vào cọc hoặc hoàn lại cho khách.</div> : null}
              <small className="muted">Hoá đơn tháng trả phòng chưa thu đã được tính lại theo số ngày ở (tiền phòng, dịch vụ, xe).</small>
              <div className="lease-lines" role="group" aria-label="Các khoản phát sinh">
                {lines.length ? null : <p className="muted small" style={{ margin: 0 }}>Không có khoản phát sinh: hoàn đủ tiền cọc.</p>}
                {lines.map((l) => (
                  <div key={l.key} className="lease-line co-line">
                    {l.k === "hoa_don" ? <span className="tag k-phong">Hoá đơn</span>
                      : <Combo value={l.k as Exclude<K, "hoa_don">} options={KINDS} label="Loại khoản" disabled={paid}
                          onChange={(v) => setLines(lines.map((x) => (x.key === l.key ? { ...x, k: v } : x)))} />}
                    <input className="input" aria-label="Diễn giải" value={l.label} disabled={paid || l.k === "hoa_don"} placeholder="Diễn giải"
                      onChange={(e) => setLines(lines.map((x) => (x.key === l.key ? { ...x, label: e.target.value } : x)))} />
                    <input className="input num" aria-label="Số tiền" inputMode="decimal" value={l.amount} disabled={paid || l.k === "hoa_don"}
                      onChange={(e) => setLines(lines.map((x) => (x.key === l.key ? { ...x, amount: e.target.value } : x)))} />
                    {!paid ? <button type="button" className="btn ghost sm" aria-label={`Bỏ khoản ${l.label}`} onClick={() => setLines(lines.filter((x) => x.key !== l.key))}>✕</button> : null}
                  </div>
                ))}
                {!paid ? (
                  <div className="row">
                    <button type="button" className="btn secondary sm" onClick={() => setLines([...lines, newLine("hu_hong")])}>+ Thêm khoản</button>
                    {q.unpaid.some((u) => !lines.some((l) => l.invoice_id === u.id))
                      ? <button type="button" className="btn ghost sm" onClick={() => setLines([...q.unpaid.filter((u) => !lines.some((l) => l.invoice_id === u.id)).map((u) => newLine("hoa_don", `Hoá đơn tháng ${mmyyyy(u.period)}`, fmt(Number(u.amount)), u.id)), ...lines])}>+ Hoá đơn chưa thu</button> : null}
                  </div>
                ) : null}
              </div>
              <dl className="kv co-sum">
                <dt>Tiền cọc đang giữ</dt><dd className="num">{vnd(deposit)}</dd>
                <dt>Tổng phát sinh</dt><dd className="num">{vnd(charges)}</dd>
              </dl>
              <div className="lease-total">
                <span>{extra > 0 ? "Khách trả thêm" : "Hoàn cọc cho khách"}</span>
                <b className="num" style={{ color: extra > 0 ? "var(--danger)" : "var(--s-done)" }}>{vnd(extra > 0 ? extra : refund)}</b>
              </div>
              {dirty && !paid ? (
                <button type="button" className="btn block" disabled={busy} onClick={() => void settle()}>
                  {busy ? "Đang lưu…" : extra > 0 ? (bill ? "Cập nhật quyết toán và mã QR" : "Xác nhận quyết toán, lập mã QR") : "Xác nhận số tiền hoàn cọc"}</button>
              ) : Number(k?.extra ?? 0) > 0 && bill ? (
                paid ? <div className="ok-box small">Đã thu đủ {vnd(Number(bill.amount))} · {bill.pay_code}.</div> : bank ? (
                  <>
                    <PayQR bank={bank} amount={Number(bill.amount)} code={bill.pay_code} maxLen={50} toast={toast}
                      note="Khách chuyển đúng số tiền và nội dung, app tự ghi nhận và trả phòng." />
                    <div className="ai-wait small" role="status"><i /><i /><i /> Đang chờ tiền về, app tự kiểm tra mỗi 5 giây</div>
                    <button type="button" className="btn secondary block" disabled={busy} onClick={() => void confirmPaid()}>Đã nhận đủ tiền (tiền mặt hoặc chuyển sai nội dung)</button>
                    <small className="muted">Sale tự xác nhận thì Kế toán sẽ đối soát lại trong mục Báo cáo → Đối soát.</small>
                  </>
                ) : bank === null ? <div className="error-box">{NO_BANK_MSG}</div> : null
              ) : k?.settled_at ? <div className="ok-box small">Đã xác nhận hoàn cọc {vnd(Number(k.refund))}. Bấm "Tiếp" để trả phòng.</div> : null}
            </section>
          ) : null}

          {step === 2 && k ? (
            <section className="stack" aria-label="Trả phòng">
              <dl className="kv">
                <dt>Ngày trả</dt><dd>{ddmmyyyy(k.checkout_date)}</dd>
                {k.elec_end != null ? <><dt>Số điện cuối</dt><dd className="num">{kwh(Number(k.elec_end))} kWh</dd></> : null}
                <dt>Tiền cọc</dt><dd className="num">{vnd(Number(k.deposit))}</dd>
                <dt>Phát sinh</dt><dd className="num">{vnd(Number(k.charges))}</dd>
                {Number(k.extra) > 0 ? <><dt>Khách trả thêm</dt><dd className="num">{vnd(Number(k.extra))} · đã thu</dd></> : null}
                <dt>Hoàn cọc</dt><dd className="num"><b>{vnd(Number(k.refund))}</b></dd>
              </dl>
              <small className="muted">Bấm "Trả phòng": hợp đồng kết thúc, phòng chuyển Trống. Kế toán và Quản lý nhận thông báo hoàn cọc; chuyển tiền xong thì Quản lý / Giám sát bấm "Đã hoàn cọc" trong hợp đồng.</small>
              <button type="button" className="btn danger block" disabled={busy} onClick={() => void finish()}>{busy ? "Đang xử lý…" : "Trả phòng"}</button>
            </section>
          ) : null}

          {err ? <div className="error-box" role="alert">{err}</div> : null}
          {step < 2 ? (
            <div className="row lease-nav">
              {step > 0 ? <button type="button" className="btn ghost" disabled={busy} onClick={() => { setErr(null); setStep(step - 1); }}>Quay lại</button> : <span />}
              {step === 0 ? <button type="button" className="btn" disabled={busy} onClick={() => void saveStep1()}>{busy ? "Đang lưu…" : "Lưu và tiếp"}</button>
                : <button type="button" className="btn" disabled={busy || !step2Ok} onClick={() => { setErr(null); setStep(2); }}>Tiếp</button>}
            </div>
          ) : null}
        </div>
      )}
    </Sheet>
  );
}

/** Biên bản trả phòng trong chi tiết hợp đồng đã kết thúc */
export function CheckoutView({ contractId, buildingId }: { contractId: string; buildingId: string }) {
  const [k, setK] = useState<(Checkout & { elec_end_photo_path: string | null; elec_end_photo_store: "r2" | "supabase" | null; elec_end_photo_thumb: boolean; refunded_at: string | null }) | null>(null);
  const [img, setImg] = useState<{ thumb: string; full: string } | null>(null);
  useEffect(() => {
    supabase.from("contract_checkouts").select("*").eq("contract_id", contractId).maybeSingle().then(({ data }) => setK((data as typeof k) ?? null));
  }, [contractId]);
  useEffect(() => {
    if (!k?.elec_end_photo_path || !k.elec_end_photo_store) return;
    const f = { id: contractId, path: k.elec_end_photo_path, store: k.elec_end_photo_store, thumb: k.elec_end_photo_thumb } as unknown as StoredFile;
    Promise.all([fileUrls([f], "thumb"), fileUrls([f], "full")]).then(([t, full]) => { if (t[contractId]) setImg({ thumb: t[contractId], full: full[contractId] ?? t[contractId] }); }).catch(() => undefined);
  }, [k?.elec_end_photo_path]);   // eslint-disable-line react-hooks/exhaustive-deps
  if (!k?.done_at) return null;
  return (
    <section className="card stack lease-saved" aria-label="Biên bản trả phòng">
      <b>Trả phòng ngày {ddmmyyyy(k.checkout_date)}</b>
      <p className="small" style={{ whiteSpace: "pre-wrap", margin: 0 }}>{k.note}</p>
      {k.elec_end != null ? (
        <div className="row" style={{ alignItems: "center", gap: 10, flexWrap: "nowrap" }}>
          {img ? <a className="re-photo" href={img.full} target="_blank" rel="noreferrer"><img src={img.thumb} alt="Ảnh đồng hồ điện lúc trả phòng" /></a> : null}
          <span className="small">Số điện lúc trả: <b className="num">{kwh(Number(k.elec_end))} kWh</b></span>
        </div>
      ) : null}
      {k.lines.length ? <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>{k.lines.map((l, i) => <li key={i}>{l.label}: <span className="num">{vnd(Number(l.amount))}</span></li>)}</ul> : null}
      <span className="small">Cọc {vnd(Number(k.deposit))} · phát sinh {vnd(Number(k.charges))}{Number(k.extra) > 0 ? ` · khách trả thêm ${vnd(Number(k.extra))}` : ""} · <b>hoàn {vnd(Number(k.refund))}</b>{k.refunded_at ? " · đã hoàn" : ""}</span>
      <FileGallery owner={{ kind: "tra_phong", buildingId, contractId }} title="Ảnh trả phòng và biên bản" canUpload={false} canDelete={false} />
    </section>
  );
}
