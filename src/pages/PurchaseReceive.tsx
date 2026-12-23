import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { friendlyError, supabase } from "../lib/supabase";
import { useSession } from "../lib/session";
import { ddmmyyyy, todayVN } from "../lib/dates";
import { pQty, type Receipt, type RecvLine, type RecvOrder } from "../lib/purchase";
import { PO_STATE_LABEL, type PoState } from "../lib/office";
import { fileUrls, listFiles, uploadFile, type StoredFile } from "../lib/files";
import { Empty, TopBar } from "../components/ui";

const num = (n: number) => String(Number(n)).replace(".", ",");
const late = (o: RecvOrder) => !!o.deliver_on && o.deliver_on < todayVN() && (o.po_state === "cho_giao" || o.po_state === "dang_giao");

/** Nhận hàng (SQL 183): đơn mua hàng ghi tôi là người nhận. Dùng chung cho nhân viên và nhà thầu phụ (không có giá, NCC). */
export function ReceiveList() {
  const [list, setList] = useState<RecvOrder[] | null>(null);
  const [all, setAll] = useState(false);
  useEffect(() => { supabase.rpc("po_receive_list").then(({ data }) => setList((data ?? []) as RecvOrder[])); }, []);
  const open = (list ?? []).filter((o) => o.po_state === "cho_giao" || o.po_state === "dang_giao");
  const shown = all ? list ?? [] : open;
  return (
    <>
      <TopBar title="Nhận hàng" />
      <main className="main stack">
        <div className="chips">
          <button className="chip" aria-pressed={!all} onClick={() => setAll(false)}>Cần nhận<span className="n">{open.length}</span></button>
          <button className="chip" aria-pressed={all} onClick={() => setAll(true)}>Tất cả<span className="n">{list?.length ?? 0}</span></button>
        </div>
        {list === null ? <p className="muted">Đang tải…</p> : !shown.length ? (
          <Empty title={all ? "Chưa có đơn hàng nào" : "Không có đơn hàng cần nhận"}>Khi đơn mua hàng ghi bạn là người nhận được duyệt, đơn sẽ hiện ở đây.</Empty>
        ) : (
          <div className="card">
            {shown.map((o) => (
              <Link key={o.id} to={`/nhan-hang/${o.id}`} className="list-row">
                <div className="grow">
                  <div className="name">{o.doc_no ?? "Đơn mua hàng"} · {o.place}</div>
                  <div className="sub">
                    {o.line_count} món{o.deliver_on ? ` · hẹn giao ${ddmmyyyy(o.deliver_on)}` : ""}{o.address ? ` · ${o.address}` : ""}
                    {o.receiver_name ? ` · nhận: ${o.receiver_name}` : ""}
                  </div>
                </div>
                <span className={`tag ${late(o) ? "st-late" : o.po_state === "da_nhan" ? "st-ok" : ""}`}>
                  {late(o) ? "Quá hạn giao" : o.po_state ? PO_STATE_LABEL[o.po_state as PoState] : ""}
                </span>
              </Link>
            ))}
          </div>
        )}
      </main>
    </>
  );
}

type Draft = Record<string, { qty: string; bad: string }>;

export function ReceiveDetail() {
  const { id = "" } = useParams();
  const { toast, refreshUnread } = useSession();
  const [order, setOrder] = useState<RecvOrder | null | undefined>(undefined);
  const [lines, setLines] = useState<RecvLine[]>([]);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [draft, setDraft] = useState<Draft>({});
  const [day, setDay] = useState(todayVN());
  const [note, setNote] = useState("");
  const [photos, setPhotos] = useState<StoredFile[]>([]);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(async () => {
    const [l, ln, rc, ph] = await Promise.all([
      supabase.rpc("po_receive_list"),
      supabase.rpc("po_receive_lines", { p_order: id }),
      supabase.rpc("po_receipts", { p_order: id }),
      listFiles("dinh_kem_de_nghi", "request_id", id),
    ]);
    setOrder(((l.data ?? []) as RecvOrder[]).find((x) => x.id === id) ?? null);
    const ls = (ln.data ?? []) as RecvLine[];
    setLines(ls);
    setReceipts((rc.data ?? []) as Receipt[]);
    setDraft(Object.fromEntries(ls.map((x) => [x.line_id, { qty: "", bad: "" }])));
    const pics = ph.filter((f) => f.path.split("/")[2]?.startsWith("nhan-hang-"));
    setPhotos(pics);
    setUrls(await fileUrls(pics, "thumb"));
  }, [id]);
  useEffect(() => { load(); }, [load]);

  const canAct = order?.po_state === "cho_giao" || order?.po_state === "dang_giao";
  const left = (l: RecvLine) => Math.max(0, Number(l.quantity) - Number(l.received));

  async function addPhotos(files: FileList | null) {
    if (!files?.length) return;
    setBusy(true);
    try {
      for (const f of Array.from(files)) await uploadFile({ kind: "dinh_kem_de_nghi", requestId: id, prefix: "nhan-hang-" }, f, { label: "nhan_hang" });
      toast("Đã tải ảnh lên.");
      const ph = (await listFiles("dinh_kem_de_nghi", "request_id", id)).filter((f) => f.path.split("/")[2]?.startsWith("nhan-hang-"));
      setPhotos(ph); setUrls(await fileUrls(ph, "thumb"));
    } catch (e) { toast((e as Error).message); }
    setBusy(false);
    if (fileRef.current) fileRef.current.value = "";
  }

  function fillAll() {
    setDraft(Object.fromEntries(lines.map((l) => [l.line_id, { qty: left(l) ? num(left(l)) : "", bad: "" }])));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const rows = lines.map((l) => ({ line_id: l.line_id, qty: pQty(draft[l.line_id]?.qty ?? ""), bad_note: (draft[l.line_id]?.bad ?? "").trim() || null }))
      .filter((r) => r.qty > 0 || r.bad_note);
    if (!rows.length) { toast("Nhập số lượng nhận cho ít nhất một món."); return; }
    for (const r of rows) {
      const l = lines.find((x) => x.line_id === r.line_id)!;
      if (!r.bad_note && r.qty > left(l)) { toast(`"${l.item_name}": nhận quá số còn lại (${num(left(l))}).`); return; }
    }
    if (!photos.length && !window.confirm("Chưa có ảnh hàng / phiếu giao. Vẫn xác nhận nhận hàng?")) return;
    setBusy(true);
    const { error } = await supabase.rpc("po_receive", { p_order: id, p_date: day, p_lines: rows, p_note: note.trim() || null });
    setBusy(false);
    if (error) { toast(friendlyError(error)); return; }
    toast("Đã xác nhận nhận hàng.");
    setNote("");
    await load(); refreshUnread();
  }

  if (order === undefined) return <><TopBar title="Nhận hàng" back="/nhan-hang" /><main className="main"><p className="muted">Đang tải…</p></main></>;
  if (order === null) return <><TopBar title="Nhận hàng" back="/nhan-hang" /><main className="main"><Empty title="Không mở được đơn này">Đơn không ghi bạn là người nhận, hoặc chưa được duyệt.</Empty></main></>;

  return (
    <>
      <TopBar title={order.doc_no ?? "Nhận hàng"} back="/nhan-hang" />
      <main className="main stack">
        <section className="card stack" style={{ gap: 4, padding: 14 }}>
          <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
            <b>{order.place}</b>
            <span className={`tag ${late(order) ? "st-late" : order.po_state === "da_nhan" ? "st-ok" : ""}`}>{late(order) ? "Quá hạn giao" : order.po_state ? PO_STATE_LABEL[order.po_state as PoState] : ""}</span>
          </div>
          <span className="small">{order.deliver_on ? `Hẹn giao ${ddmmyyyy(order.deliver_on)}` : "Chưa hẹn ngày giao"}{order.address ? ` · ${order.address}` : ""}</span>
          <span className="small muted">Người nhận: {order.receiver_name ?? "?"} · Mua hàng: {order.buyer_name ?? "?"}{order.received_on ? ` · nhận đủ ngày ${ddmmyyyy(order.received_on)}` : ""}</span>
        </section>

        <form className="card stack" style={{ padding: 14, gap: 10 }} onSubmit={submit}>
          <div className="row" style={{ justifyContent: "space-between", gap: 8 }}>
            <h2 className="dn-h" style={{ margin: 0 }}>Hàng trong đơn</h2>
            {canAct ? <button type="button" className="btn ghost sm" onClick={fillAll}>Nhận đủ số còn lại</button> : null}
          </div>
          {lines.map((l) => {
            const d = draft[l.line_id] ?? { qty: "", bad: "" };
            return (
              <div key={l.line_id} className="stack recv-line" style={{ gap: 6, paddingBottom: 10, borderBottom: "1px solid var(--line)" }}>
                <div>
                  <b>{l.line_no}. {l.item_name}</b>{l.spec ? <span className="muted"> · {l.spec}</span> : null}
                  <div className="small num">Đặt {num(l.quantity)} {l.unit ?? ""} · đã nhận đạt {num(l.received)}{Number(l.bad) ? ` · không đạt ${num(l.bad)}` : ""} · còn {num(left(l))}</div>
                </div>
                {canAct ? (
                  <div className="row" style={{ gap: 8, flexWrap: "nowrap", alignItems: "flex-start" }}>
                    <label className="field" style={{ flex: "0 0 110px" }}><span className="small">SL nhận lần này</span>
                      <input className="input num" inputMode="decimal" value={d.qty} placeholder="0" aria-label={`Số lượng nhận ${l.item_name}`}
                        onChange={(e) => setDraft({ ...draft, [l.line_id]: { ...d, qty: e.target.value } })} /></label>
                    <label className="field grow"><span className="small">Ghi chú không đạt <span className="muted">(để trống là đạt)</span></span>
                      <input className="input" maxLength={300} value={d.bad} placeholder="VD: 2 cái vỡ, sai màu" aria-label={`Ghi chú không đạt ${l.item_name}`}
                        onChange={(e) => setDraft({ ...draft, [l.line_id]: { ...d, bad: e.target.value } })} /></label>
                  </div>
                ) : null}
              </div>
            );
          })}
          {canAct ? (
            <>
              <div className="row" style={{ gap: 8, alignItems: "flex-end" }}>
                <label className="field" style={{ flex: "0 0 160px" }}><span>Ngày nhận</span>
                  <input type="date" className="input" value={day} max={todayVN()} onChange={(e) => setDay(e.target.value)} /></label>
                <label className="field grow"><span>Ghi chú</span>
                  <input className="input" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder="VD: Xe giao lúc 9h, NCC hẹn giao bù mai" /></label>
              </div>
              <div className="stack" style={{ gap: 6 }}>
                <span className="small"><b>Ảnh hàng, phiếu giao</b> · {photos.length} ảnh</span>
                {photos.length ? (
                  <div className="row" style={{ gap: 6 }}>
                    {photos.map((p) => urls[p.id] ? <img key={p.id} src={urls[p.id]} alt="Ảnh nhận hàng" style={{ width: 72, height: 72, objectFit: "cover", borderRadius: 8 }} /> : null)}
                  </div>
                ) : null}
                <input ref={fileRef} type="file" accept="image/*" capture="environment" multiple className="input" disabled={busy}
                  onChange={(e) => void addPhotos(e.target.files)} aria-label="Chụp ảnh hàng" />
              </div>
              <button className="btn" disabled={busy}>{busy ? "Đang lưu…" : "Xác nhận nhận hàng"}</button>
            </>
          ) : null}
        </form>

        {receipts.length ? (
          <section className="card stack" style={{ padding: 14, gap: 8 }}>
            <h2 className="dn-h" style={{ margin: 0 }}>Các lần nhận</h2>
            {receipts.map((r) => (
              <div key={r.id} className="small">
                <b>{ddmmyyyy(r.received_on)}</b> · {r.by_name ?? "?"}{r.note ? ` · ${r.note}` : ""}
                <ul className="plain-list" style={{ margin: "2px 0 0" }}>
                  {r.lines.map((x) => <li key={x.line_id}>{x.item_name}: {num(x.qty)} {x.unit ?? ""}{x.bad_note ? <b className="err-text"> · không đạt: {x.bad_note}</b> : null}</li>)}
                </ul>
              </div>
            ))}
          </section>
        ) : null}
      </main>
    </>
  );
}
