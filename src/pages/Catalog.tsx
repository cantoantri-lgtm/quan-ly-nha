import { useEffect, useState, type FormEvent } from "react";
import { useSession } from "../lib/session";
import { Combo, Empty, Sheet, TopBar } from "../components/ui";
import { INCOME_RATES } from "../lib/income";
import { CATALOG_KIND, deleteCatalog, moveCatalog, REPORT_GROUP, saveCatalog, useCatalog,
  type CatalogItem, type CatalogKind, type ReportGroup } from "../lib/catalog";

/** Danh mục khoản thu khác và khoản chi (SQL 181). Mọi nhân sự xem; Quản lý, Kế toán thêm / sửa / ẩn (CSDL kiểm tra). */
export default function Catalog() {
  const { isManager, isAccountant, toast } = useSession();
  const canEdit = isManager || isAccountant;
  const [kind, setKind] = useState<CatalogKind>("thu_khac");
  const [showOff, setShowOff] = useState(false);
  const [open, setOpen] = useState<CatalogItem | "new" | null>(null);
  const thu = useCatalog("thu_khac");
  const chi = useCatalog("khoan_chi");
  const cur = kind === "thu_khac" ? thu : chi;
  const offCount = cur.items.filter((x) => !x.is_active).length;
  const shown = cur.items.filter((x) => showOff || x.is_active);

  async function move(x: CatalogItem, up: boolean) {
    try { await moveCatalog(x.id, up); } catch (e) { toast((e as Error).message); }
  }

  return (
    <>
      <TopBar title="Danh mục thu chi" back="/"
        action={canEdit ? <button className="tb-action" onClick={() => setOpen("new")}>+ Thêm</button> : undefined} />
      <main className="main stack">
        <div className="chips">
          <button className="chip" aria-pressed={kind === "thu_khac"} onClick={() => setKind("thu_khac")}>Khoản thu khác<span className="n">{thu.active.length}</span></button>
          <button className="chip" aria-pressed={kind === "khoan_chi"} onClick={() => setKind("khoan_chi")}>Khoản chi<span className="n">{chi.active.length}</span></button>
          {offCount ? <button className="chip" aria-pressed={showOff} onClick={() => setShowOff(!showOff)}>Hiện khoản đã ẩn<span className="n">{offCount}</span></button> : null}
        </div>
        <p className="muted small" style={{ margin: 0 }}>
          {kind === "thu_khac" ? "Các khoản hiện trong ô chọn khi Ghi khoản thu khác của toà." : "Các khoản hiện trong ô chọn khi Ghi khoản chi toà và khi lập đề nghị thanh toán gắn toà."}
          {canEdit ? " Bấm vào một khoản để sửa, mũi tên để đổi thứ tự." : ""}
        </p>
        {!shown.length ? <Empty title="Chưa có khoản nào">{canEdit ? "Bấm + Thêm để thêm khoản đầu tiên." : null}</Empty> : (
          <div className="card">
            {shown.map((x, i) => (
              <div key={x.id} className="list-row">
                <div className="grow" role="button" tabIndex={0} style={{ cursor: canEdit ? "pointer" : undefined }}
                  onClick={() => canEdit && setOpen(x)} onKeyDown={(e) => e.key === "Enter" && canEdit && setOpen(x)}>
                  <div className="name">{x.name}{" "}
                    {x.is_system ? <span className="tag">Hệ thống</span> : null}{" "}
                    {!x.is_active ? <span className="tag">Đã ẩn</span> : null}</div>
                  <div className="sub">
                    {x.kind === "thu_khac"
                      ? [`Báo cáo: ${REPORT_GROUP[x.report_group ?? "pt"]}`, `thuế mặc định ${x.vat_rate ?? 8}%`, x.note].filter(Boolean).join(" · ")
                      : x.note ?? ""}
                  </div>
                </div>
                {canEdit ? (
                  <div className="row" style={{ gap: 4, flexWrap: "nowrap" }}>
                    <button className="btn ghost sm" aria-label={`Đưa ${x.name} lên`} disabled={i === 0} onClick={() => move(x, true)}>↑</button>
                    <button className="btn ghost sm" aria-label={`Đưa ${x.name} xuống`} disabled={i === shown.length - 1} onClick={() => move(x, false)}>↓</button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </main>
      <CatalogSheet open={open !== null} item={open === "new" ? null : open} kind={kind} onClose={() => setOpen(null)}
        onDone={(msg) => { setOpen(null); toast(msg); }} />
    </>
  );
}

const GROUP_OPTS = Object.entries(REPORT_GROUP) as [ReportGroup, string][];

function CatalogSheet({ open, item, kind, onClose, onDone }: {
  open: boolean; item: CatalogItem | null; kind: CatalogKind; onClose: () => void; onDone: (msg: string) => void;
}) {
  const { toast } = useSession();
  const [k, setK] = useState<CatalogKind>(kind);
  const [name, setName] = useState("");
  const [group, setGroup] = useState<ReportGroup>("pt");
  const [vat, setVat] = useState("8");
  const [active, setActive] = useState(true);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setK(item?.kind ?? kind); setName(item?.name ?? ""); setGroup(item?.report_group ?? "pt");
    setVat(String(item?.vat_rate ?? 8)); setActive(item?.is_active ?? true); setNote(item?.note ?? "");
  }, [open, item, kind]);
  const sys = !!item?.is_system;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) { toast("Nhập tên khoản."); return; }
    setBusy(true);
    try {
      await saveCatalog({ id: item?.id, kind: k, name, group: k === "thu_khac" ? group : null, vat: k === "thu_khac" ? Number(vat) : null, active, note });
      onDone(item ? "Đã lưu thay đổi." : `Đã thêm "${name.trim()}" vào ${CATALOG_KIND[k].toLowerCase()}.`);
    } catch (ex) { toast((ex as Error).message); }
    setBusy(false);
  }
  async function remove() {
    if (!item) return;
    setBusy(true);
    try { await deleteCatalog(item.id); onDone(`Đã xoá "${item.name}".`); } catch (ex) { toast((ex as Error).message); }
    setBusy(false);
  }

  return (
    <Sheet open={open} onClose={onClose} title={item ? "Sửa khoản trong danh mục" : "Thêm khoản vào danh mục"}>
      <form className="stack" onSubmit={submit}>
        {!item ? (
          <label className="field"><span>Loại</span><Combo id="cat-kind" value={k} options={CATALOG_KIND} onChange={setK} label="Loại" /></label>
        ) : null}
        <label className="field"><span>Tên khoản *</span>
          <input id="cat-name" className="input" maxLength={40} value={name} disabled={sys} onChange={(e) => setName(e.target.value)}
            placeholder={k === "thu_khac" ? "VD: Phí giữ hành lý" : "VD: Mua vật tư tiêu hao"} required /></label>
        {k === "thu_khac" ? (
          <div className="row" style={{ gap: 8, alignItems: "flex-start" }}>
            <label className="field" style={{ flex: "1 1 160px" }}><span>Vào cột báo cáo</span>
              <Combo id="cat-group" value={group} options={GROUP_OPTS} onChange={setGroup} disabled={sys} label="Vào cột báo cáo" /></label>
            <label className="field" style={{ flex: "1 1 140px" }}><span>Thuế suất mặc định</span>
              <Combo id="cat-vat" value={vat} options={INCOME_RATES} onChange={setVat} label="Thuế suất mặc định" /></label>
          </div>
        ) : null}
        <label className="field"><span>Ghi chú (không bắt buộc)</span>
          <input id="cat-note" className="input" maxLength={200} value={note} onChange={(e) => setNote(e.target.value)} placeholder="VD: Dùng cho khách lưu trú trả tiền mặt tại quầy" /></label>
        <label className="check-row"><input type="checkbox" checked={active} disabled={sys} onChange={(e) => setActive(e.target.checked)} /> Đang dùng (bỏ chọn để ẩn khỏi ô chọn, chứng từ cũ giữ nguyên)</label>
        {sys ? <small className="muted">Khoản hệ thống: báo cáo dựa vào tên này nên chỉ sửa được thuế suất và ghi chú.</small>
          : item ? <small className="muted">Khoản đã có chứng từ thì không đổi tên, không xoá được. Muốn thay, hãy ẩn khoản cũ rồi thêm khoản mới.</small> : null}
        <button className="btn block" disabled={busy}>{busy ? "Đang lưu…" : "Lưu"}</button>
        {item && !sys ? <button type="button" className="btn danger block" disabled={busy} onClick={remove}>Xoá khoản này</button> : null}
      </form>
    </Sheet>
  );
}
