import { useCallback, useEffect, useRef, useState } from "react";
import { callAccountFn, friendlyError, normPhone, supabase } from "../lib/supabase";
import { useSession } from "../lib/session";
import { parseMoney, vnd } from "../lib/money";
import { todayVN, ddmmyyyy } from "../lib/dates";
import { purgeQueued, uploadFile } from "../lib/files";
import { accountIdError, ID_NAME, ID_PHOTOS, ID_TYPES, idError, normId, type IdType } from "../lib/idDoc";
import { buildingBank, NO_BANK_MSG, type PaySettings } from "../lib/vietqr";
import type { Building } from "../lib/labels";
import { Combo, copyText, Sheet, tempPassword } from "./ui";
import { ContractTerm } from "./ContractTerm";
import ElecStartField, { elecStartColumns, elecStartError, emptyElecStart, type ElecStart } from "./ElecStartField";
import VehiclesPanel from "./VehiclesPanel";
import BillingDayField from "./BillingDay";
import { buildingPrices, emptyPrices, priceColumns, pricesText, UnitPriceFields, type Prices } from "./UnitPrices";
import FileGallery from "./FileGallery";
import PayQR from "./PayQR";
import { credText } from "../pages/Customers";
import "../lease.css";

/* Bảng "Cho thuê phòng" 5 bước (SQL 123, hiện trạng phòng SQL 130). Hồ sơ lưu thành hợp đồng "Chờ thanh toán"; phòng chỉ chuyển
   "Đang cho thuê" khi phiếu nhận phòng (cọc + tiền phòng + khoản khác, 1 mã QR) đã thu đủ. */

export type LeaseRoom = { id: string; code: string; list_price: number | null; max_occupants: number | null; rent_mode: "thang" | "dem" };
type Person = { key: string; name: string; phone: string; idType: IdType; nationality: string; idNo: string; photos: Record<string, File | null> };
type Line = { key: string; k: "coc" | "phong" | "khac"; label: string; amount: string };
type Bill = { id: string; pay_code: string; amount: number; status: string; lines: { k: Line["k"]; label: string; amount: number }[] | null; note: string | null };
type Saved = {
  tenantId: string; people: string[]; start: string; end: string | null; rent: number; deposit: number; files: number;
  elec: number | null; elecAt: string | null; prepaidTo: string | null; hasAccount: boolean;
  handoverNote: string; photos: number;
};

const STEPS = ["Khách thuê", "Hợp đồng", "Xe & số điện", "Hiện trạng", "Phiếu thu"] as const;
const MIN_PHOTOS = 3;
let seq = 0;
const newPerson = (): Person => ({ key: `p${++seq}`, name: "", phone: "", idType: "cccd", nationality: "", idNo: "", photos: {} });
const newLine = (k: Line["k"], label: string, amount = ""): Line => ({ key: `l${++seq}`, k, label, amount });
const fmt = (n: number) => new Intl.NumberFormat("vi-VN").format(Math.round(n));
const monthOf = (d: string) => d.slice(0, 7) + "-01";
function addMonths(m: string, n: number) { const y = Number(m.slice(0, 4)), mo = Number(m.slice(5, 7)) - 1 + n; return `${y + Math.floor(mo / 12)}-${String((mo % 12) + 1).padStart(2, "0")}-01`; }
const mmyyyy = (m: string) => `${m.slice(5, 7)}/${m.slice(0, 4)}`;

export default function LeaseWizard({ building, room, contractId, onClose, onDone }: {
  building: Building; room: LeaseRoom; contractId?: string | null; onClose: () => void; onDone: (msg: string) => void;
}) {
  const { toast, isLeadUp } = useSession();
  const [cid, setCid] = useState<string | null>(contractId ?? null);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [loading, setLoading] = useState(!!contractId);
  const [step, setStep] = useState(0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // Bước 1
  const [people, setPeople] = useState<Person[]>(() => (contractId ? [] : [newPerson()]));
  const [repKey, setRepKey] = useState(() => people[0]?.key ?? "");
  const [tConsent, setTConsent] = useState(false);
  // Khách thuê tháng mặc định tạo tài khoản app; khách ở ngắn hạn (thuê đêm) thì không
  const [makeAcc, setMakeAcc] = useState(room.rent_mode === "thang");
  const [accPw, setAccPw] = useState(tempPassword());
  const [cred, setCred] = useState<string>("");
  // Bước 2
  const [cStart, setCStart] = useState(todayVN());
  const [cEnd, setCEnd] = useState("");
  const [cRent, setCRent] = useState(room.list_price != null ? fmt(room.list_price) : "");
  const [cDep, setCDep] = useState("");
  const [fContract, setFContract] = useState<File[]>([]);
  const [prices, setPrices] = useState<Prices>(emptyPrices);
  const [billDay, setBillDay] = useState("3");
  // Bước 3
  const [elecStart, setElecStart] = useState<ElecStart>(emptyElecStart);
  // Bước 4: hiện trạng phòng lúc nhận
  const [hNote, setHNote] = useState("");
  const [hCount, setHCount] = useState(0);
  // Bước 5
  const [lines, setLines] = useState<Line[]>([]);
  const [prepaidTo, setPrepaidTo] = useState("");
  const [bill, setBill] = useState<Bill | null>(null);
  const [bank, setBank] = useState<PaySettings | null | undefined>(undefined);
  const [confirmCancel, setConfirmCancel] = useState(false);
  // Bước đã lưu (bấm lại sau lỗi thì không tạo trùng)
  const done = useRef<{ tenants: Record<string, { id: string; up: Set<string> }>; occ: Set<string>; files: Set<File>; acc?: boolean }>({ tenants: {}, occ: new Set(), files: new Set() });

  const maxPeople = room.max_occupants;
  const setPerson = (key: string, patch: Partial<Person>) => setPeople((ps) => ps.map((x) => (x.key === key ? { ...x, ...patch } : x)));

  const load = useCallback(async (id: string, jump = false) => {
    const [c, occ, f, b, h] = await Promise.all([
      supabase.from("contracts").select("tenant_id,start_date,end_date,rent_amount,deposit_amount,elec_start,elec_start_at,prepaid_to,status,handover_note,elec_price,water_price,vehicle_fee,service_fee,billing_day").eq("id", id).single(),
      supabase.from("contract_occupants").select("tenant_id,tenants(full_name)").eq("contract_id", id).is("move_out", null),
      supabase.from("files").select("id", { count: "exact", head: true }).eq("kind", "hop_dong").eq("contract_id", id),
      supabase.from("customer_bills").select("id,pay_code,amount,status,lines,note").eq("contract_id", id).eq("kind", "nhan_phong").neq("status", "huy").order("created_at", { ascending: false }).limit(1).maybeSingle(),
      supabase.from("files").select("id", { count: "exact", head: true }).eq("kind", "hien_trang").eq("contract_id", id),
    ]);
    if (c.error) { setErr(friendlyError(c.error)); setLoading(false); return; }
    const k = c.data as { tenant_id: string; start_date: string; end_date: string | null; rent_amount: number; deposit_amount: number; elec_start: number | null; elec_start_at: string | null; prepaid_to: string | null; status: string; handover_note: string | null;
      elec_price: number | null; water_price: number | null; vehicle_fee: number | null; service_fee: number | null; billing_day: number };
    const acc = await supabase.from("customer_profiles").select("id", { count: "exact", head: true }).eq("tenant_id", k.tenant_id);
    const names = ((occ.data ?? []) as unknown as { tenant_id: string; tenants: { full_name: string } | null }[])
      .sort((a) => (a.tenant_id === k.tenant_id ? -1 : 1)).map((o) => o.tenants?.full_name ?? "");
    const s: Saved = { tenantId: k.tenant_id, people: names, start: k.start_date, end: k.end_date, rent: Number(k.rent_amount), deposit: Number(k.deposit_amount ?? 0),
      files: f.count ?? 0, elec: k.elec_start, elecAt: k.elec_start_at, prepaidTo: k.prepaid_to, hasAccount: (acc.count ?? 0) > 0,
      handoverNote: k.handover_note ?? "", photos: h.count ?? 0 };
    setSaved(s);
    setHNote(s.handoverNote); setHCount(s.photos); setPrices(pricesText(k)); setBillDay(String(k.billing_day ?? 3));
    setCStart(s.start); setCEnd(s.end ?? ""); setCRent(fmt(s.rent)); setCDep(s.deposit ? fmt(s.deposit) : "");
    const bb = (b.data as Bill | null) ?? null;
    setBill(bb);
    const start = monthOf(s.start);
    setPrepaidTo(s.prepaidTo ?? start);
    setLines(bb?.lines?.length ? bb.lines.map((l) => newLine(l.k, l.label, fmt(l.amount)))
      : [...(s.deposit ? [newLine("coc", "Tiền cọc", fmt(s.deposit))] : []), newLine("phong", `Tiền phòng tháng ${mmyyyy(start)}`, fmt(s.rent))]);
    if (k.status === "hieu_luc") { onDone(`Phòng ${room.code} đã chuyển Đang cho thuê.`); return; }
    if (jump) setStep(!s.files ? 1 : room.rent_mode === "thang" && s.elec == null ? 2 : s.photos < MIN_PHOTOS || !s.handoverNote.trim() ? 3 : 4);
    setLoading(false);
  }, [onDone, room.code, room.rent_mode]);

  useEffect(() => { if (contractId) void load(contractId, true); }, [contractId, load]);
  // Hồ sơ mới: điền sẵn đơn giá chung của toà, sale sửa theo thoả thuận với khách
  useEffect(() => { if (!contractId) buildingPrices(building.id).then((b) => setPrices(pricesText(b))).catch(() => undefined); }, []);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    buildingBank(building.id).then(setBank);
  }, []);

  // Khách chuyển khoản: kiểm tra 5 giây/lần, tiền về đủ thì xong
  useEffect(() => {
    if (step !== 4 || !bill || bill.status === "da_thanh_toan" || !cid) return;
    const t = window.setInterval(async () => {
      const { data } = await supabase.from("customer_bills").select("status,note").eq("id", bill.id).maybeSingle();
      const st = (data as { status: string; note: string | null } | null);
      if (st?.status === "da_thanh_toan") { window.clearInterval(t); await finish(st.note); }
    }, 5000);
    return () => window.clearInterval(t);
  }, [step, bill, cid]);   // eslint-disable-line react-hooks/exhaustive-deps

  async function finish(note: string | null) {
    const { data } = await supabase.from("contracts").select("status").eq("id", cid!).single();
    if ((data as { status: string } | null)?.status === "hieu_luc") { onDone(`Đã thu đủ. Phòng ${room.code} chuyển Đang cho thuê.`); return; }
    setErr(`Đã nhận tiền nhưng chưa nhận phòng được${note ? `: ${note.split("chưa nhận phòng:").pop()?.trim()}` : ""}. Quản lý đã được báo để xử lý.`);
    await load(cid!);
  }

  /* ---------- Bước 1 → 2: kiểm tra người ở (lưu ở bước 2) ---------- */
  function checkPeople(): string | null {
    if (!saved && !people.length) return "Thêm ít nhất một người ở.";
    const total = (saved?.people.length ?? 0) + people.length;
    if (maxPeople != null && total > maxPeople) return `Phòng tối đa ${maxPeople} người, đang khai ${total} người.`;
    const seen = new Set<string>();
    for (const [i, x] of people.entries()) {
      const who = `Người ở ${(saved?.people.length ?? 0) + i + 1}`;
      const id = normId(x.idType, x.idNo), nm = x.name.trim(), doc = ID_NAME[x.idType];
      if (!nm) return `${who}: nhập họ tên.`;
      const bad = idError(x.idType, id); if (bad) return `${who} (${nm}): ${bad}.`;
      if (x.idType === "passport" && !x.nationality.trim()) return `${who} (${nm}): nhập quốc tịch.`;
      if (seen.has(id)) return `${who} (${nm}): số ${doc} bị trùng với người khác trong phòng.`;
      seen.add(id);
      const miss = ID_PHOTOS[x.idType].filter((p) => p.required && !x.photos[p.label]);
      if (miss.length) return `${who} (${nm}): cần ảnh ${doc} – ${miss.map((p) => p.text.toLowerCase()).join(", ")}.`;
    }
    // Số điện thoại không bắt buộc (anh Trí chốt 10/12/2026): để trống thì bỏ qua tạo tài khoản app, không báo lỗi
    const repP = people.find((x) => x.key === repKey) ?? people[0];
    if (!saved && makeAcc && repP && normPhone(repP.phone)) {
      const rep = repP;
      if (!/^0\d{9}$/.test(normPhone(rep.phone))) return `Khách đại diện ${rep.name.trim()}: số điện thoại cần 10 số, bắt đầu bằng 0 (hoặc để trống nếu khách không dùng app).`;
      const accBad = accountIdError(rep.idType, normId(rep.idType, rep.idNo)); if (accBad) return `Khách đại diện ${rep.name.trim()}: ${accBad}.`;
      if (accPw.length < 6) return "Mật khẩu tạm cần ít nhất 6 ký tự.";
    }
    if (people.length && !tConsent) return "Cần tích xác nhận khách đồng ý cho lưu CCCD / hộ chiếu.";
    return null;
  }

  /* ---------- Bước 2: lưu khách, hồ sơ chờ thanh toán, người ở cùng, file hợp đồng, tài khoản app ---------- */
  async function saveContract() {
    const rentN = parseMoney(cRent), depN = cDep.trim() ? parseMoney(cDep) : 0;
    if (!cStart || !cEnd) return setErr("Nhập ngày hiệu lực hợp đồng: từ ngày và đến ngày.");
    if (cEnd < cStart) return setErr("Ngày kết thúc hợp đồng phải sau ngày bắt đầu.");
    if (rentN == null || rentN <= 0) return setErr("Nhập giá thuê tháng của hợp đồng.");
    if (depN == null) return setErr("Tiền cọc chưa đúng.");
    const pc = priceColumns(prices); if (typeof pc === "string") return setErr(pc);
    if (!(saved?.files) && !fContract.length) return setErr("Cần tải lên ít nhất một ảnh hoặc file PDF hợp đồng.");
    const bad = checkPeople(); if (bad) { setStep(0); return setErr(bad); }
    setBusy(true); setErr(null);
    const D = done.current, bid = building.id, stop = (m: string) => { setBusy(false); setErr(m); };
    for (const x of people) {
      if (!D.tenants[x.key]) {
        const t = await supabase.from("tenants").insert({
          building_id: bid, full_name: x.name.trim(), phone: x.phone.trim() || null, id_number: normId(x.idType, x.idNo), id_type: x.idType,
          nationality: x.idType === "passport" ? x.nationality.trim() || null : null, cccd_consent_at: new Date().toISOString(), cccd_consent_note: "Khách đồng ý trực tiếp",
        }).select("id").single();
        if (t.error) return stop(`Chưa thêm được khách ${x.name.trim()}: ${friendlyError(t.error)}`);
        D.tenants[x.key] = { id: t.data.id, up: new Set() };
      }
      const T = D.tenants[x.key];
      for (const ph of ID_PHOTOS[x.idType]) {
        const f = x.photos[ph.label];
        if (!f || T.up.has(ph.label)) continue;
        try { await uploadFile({ kind: "cccd", buildingId: bid, tenantId: T.id }, f, { label: ph.label }); T.up.add(ph.label); }
        catch (e2) { return stop(`Chưa tải được ảnh ${ID_NAME[x.idType]} (${ph.text.toLowerCase()}) của ${x.name.trim()}: ${friendlyError(e2)}. Bấm Lưu để thử lại.`); }
      }
    }
    let id = cid;
    const rep = people.find((x) => x.key === repKey) ?? people[0];
    const fields = { start_date: cStart, end_date: cEnd, rent_amount: rentN, deposit_amount: depN, ...pc, ...(isLeadUp ? { billing_day: Number(billDay) || 3 } : {}) };
    if (!id) {
      const c = await supabase.from("contracts").insert({ room_id: room.id, tenant_id: D.tenants[rep.key].id, billing_day: 3, status: "cho_thanh_toan", ...fields }).select("id").single();
      if (c.error) return stop(`Chưa lưu được hồ sơ: ${friendlyError(c.error)}`);
      id = c.data.id as string; setCid(id);
    } else {
      const u = await supabase.from("contracts").update(fields).eq("id", id);
      if (u.error) return stop(`Chưa lưu được hợp đồng: ${friendlyError(u.error)}`);
    }
    for (const x of people) {
      if (D.occ.has(x.key) || (!saved && x.key === rep.key)) continue;
      const o = await supabase.from("contract_occupants").insert({ contract_id: id, tenant_id: D.tenants[x.key].id, move_in: cStart });
      if (o.error) return stop(`Chưa thêm được người ở ${x.name.trim()}: ${friendlyError(o.error)}`);
      D.occ.add(x.key);
    }
    for (const f of fContract) {
      if (D.files.has(f)) continue;
      try { await uploadFile({ kind: "hop_dong", buildingId: bid, contractId: id }, f); D.files.add(f); }
      catch (e2) { return stop(`Chưa tải được file hợp đồng ${f.name}: ${friendlyError(e2)}. Bấm Lưu để thử lại.`); }
    }
    if (!saved && makeAcc && !D.acc && !normPhone(rep.phone)) {
      toast("Khách đại diện chưa có số điện thoại nên chưa tạo tài khoản app. Khi có số, tạo ở mục Tài khoản khách.");
      D.acc = true;
    }
    if (!saved && makeAcc && !D.acc) {
      const p = normPhone(rep.phone);
      try {
        const r = await callAccountFn<{ id: string }>({ action: "create_customer", full_name: rep.name.trim(), phone: p, cccd: normId(rep.idType, rep.idNo), id_type: rep.idType, password: accPw });
        const { error } = await supabase.rpc("customer_assign_room", { p_customer: r.id, p_room: room.id });
        if (error) toast(`Gán phòng cho tài khoản app: ${friendlyError(error)}`);
        setCred(credText(rep.name.trim(), p, accPw));
      } catch (e2) { toast(`Tài khoản app: ${(e2 as Error).message}`); }
      D.acc = true;
    }
    setPeople([]); setFContract([]); D.tenants = {}; D.occ = new Set(); D.files = new Set();
    await load(id!);
    setBusy(false); setStep(2);
  }

  /* ---------- Bước 3: số điện đầu kỳ ---------- */
  async function saveElec() {
    if (elecStart.reading.trim() || elecStart.photo) {
      const eb = elecStartError(elecStart); if (eb) return setErr(eb);
      setBusy(true); setErr(null);
      const { error } = await supabase.from("contracts").update(elecStartColumns(elecStart)).eq("id", cid!);
      setBusy(false);
      if (error) return setErr(friendlyError(error));
      setElecStart(emptyElecStart);
      await load(cid!);
    } else if (room.rent_mode === "thang" && saved?.elec == null) {
      return setErr("Nhập số điện đầu kỳ và chụp ảnh đồng hồ.");
    }
    setErr(null); setStep(3);
  }

  /* ---------- Bước 4: hiện trạng phòng (bắt buộc ≥ 3 ảnh + ghi chú) ---------- */
  async function saveHandover() {
    if (hCount < MIN_PHOTOS) return setErr(`Chụp ít nhất ${MIN_PHOTOS} ảnh hiện trạng phòng (đang có ${hCount}).`);
    const note = hNote.trim();
    if (!note) return setErr("Ghi chú hiện trạng phòng và nội thất.");
    if (note !== saved?.handoverNote.trim()) {
      setBusy(true);
      const { error } = await supabase.from("contracts").update({ handover_note: note, handover_at: new Date().toISOString() }).eq("id", cid!);
      setBusy(false);
      if (error) return setErr(friendlyError(error));
      setSaved((s) => (s ? { ...s, handoverNote: note, photos: hCount } : s));
    }
    setErr(null); setStep(4);
  }

  /* ---------- Bước 5: phiếu thu ---------- */
  const parsed = lines.map((l) => ({ ...l, n: parseMoney(l.amount) }));
  const total = parsed.reduce((s, l) => s + (l.n ?? 0), 0);
  const billLines = parsed.map((l) => ({ k: l.k, label: l.label.trim(), amount: Math.round(l.n ?? 0) }));
  const dirty = !bill || Math.round(Number(bill.amount)) !== Math.round(total) || JSON.stringify((bill.lines ?? []).map((l) => [l.k, l.label, Math.round(l.amount)])) !== JSON.stringify(billLines.map((l) => [l.k, l.label, l.amount]))
    || (saved?.prepaidTo ?? "") !== prepaidTo;
  const paid = bill?.status === "da_thanh_toan";

  async function saveBill(): Promise<Bill | null> {
    if (!parsed.length) { setErr("Phiếu thu chưa có dòng nào."); return null; }
    const bad = parsed.find((l) => l.n == null || l.n <= 0);
    if (bad) { setErr(`Dòng "${bad.label || "chưa đặt tên"}": nhập số tiền lớn hơn 0.`); return null; }
    if (parsed.filter((l) => l.k === "coc").length > 1) { setErr("Phiếu chỉ có một dòng tiền cọc."); return null; }
    setBusy(true); setErr(null);
    const { data, error } = await supabase.rpc("lease_bill_save", { p_contract: cid, p_lines: billLines, p_prepaid_to: prepaidTo });
    setBusy(false);
    if (error) { setErr(friendlyError(error)); return null; }
    const b = data as Bill; setBill(b); setSaved((s) => (s ? { ...s, prepaidTo } : s));
    return b;
  }
  async function confirmPaid(cash = false) {
    const b = dirty ? await saveBill() : bill;
    if (!b) return;
    if (!window.confirm(`Xác nhận đã nhận đủ ${vnd(Number(b.amount))} ${cash ? "tiền mặt" : "chuyển khoản"} của phòng ${room.code}? Phòng sẽ chuyển Đang cho thuê.`)) return;
    setBusy(true);
    const { error } = await supabase.rpc("cbill_set", { p_bill: b.id, p_action: cash ? "tien_mat" : "xac_nhan" });
    if (error) { setBusy(false); setErr(friendlyError(error)); return; }
    const { data } = await supabase.from("customer_bills").select("note").eq("id", b.id).maybeSingle();
    setBusy(false);
    await finish((data as { note: string | null } | null)?.note ?? null);
  }
  async function cancelLease() {
    setBusy(true);
    if (bill && !paid) await supabase.rpc("cbill_set", { p_bill: bill.id, p_action: "huy" });
    const { error } = await supabase.from("contracts").update({ status: "da_huy", note: "Sale huỷ hồ sơ chờ thanh toán" }).eq("id", cid!);
    setBusy(false);
    if (error) { setErr(friendlyError(error)); return; }
    void purgeQueued();
    onDone(`Đã huỷ hồ sơ cho thuê phòng ${room.code}.`);
  }

  function next() {
    setErr(null);
    if (step === 0) { const bad = checkPeople(); if (bad) return setErr(bad); setStep(1); }
    else if (step === 1) void saveContract();
    else if (step === 2) void saveElec();
    else if (step === 3) void saveHandover();
  }
  const elecOk = room.rent_mode !== "thang" || saved?.elec != null;
  const handOk = hCount >= MIN_PHOTOS && !!saved?.handoverNote.trim();
  const reach = (i: number) => i === 0 || i === 1 || (!!cid && (i === 2 || (i === 3 && elecOk) || (i === 4 && elecOk && handOk)));
  const startMonth = monthOf(cStart || todayVN());
  const months = Array.from({ length: 12 }, (_, i) => addMonths(startMonth, i));

  return (
    <Sheet open onClose={onClose} title={`Cho thuê phòng ${room.code}`}>
      {loading ? <div className="loading">Đang mở hồ sơ…</div> : (
        <div className="stack lease">
          <ol className="lease-steps" aria-label="Các bước">
            {STEPS.map((s, i) => (
              <li key={s} aria-current={step === i ? "step" : undefined} className={i < step ? "done" : ""}>
                <button type="button" disabled={busy || !reach(i) || i === step} onClick={() => { setErr(null); setStep(i); }}><b>{i + 1}</b><span>{s}</span></button>
              </li>
            ))}
          </ol>
          <p className="muted small lease-note">Phòng chuyển "Đang cho thuê" khi khách trả đủ tiền cọc và tiền phòng. Trước đó hồ sơ ở trạng thái chờ thanh toán.</p>

          {step === 0 ? (
            <section className="stack" aria-label="Khách thuê">
              {saved ? (
                <div className="card lease-saved">
                  <b>Đã lưu {saved.people.length} người ở</b>
                  <ul>{saved.people.map((n, i) => <li key={i}>{n}{i === 0 ? " · đại diện, đứng tên hợp đồng" : ""}</li>)}</ul>
                </div>
              ) : null}
              {people.map((x, i) => (
                <fieldset key={x.key} className="occ-person stack">
                  <legend className="row" style={{ justifyContent: "space-between", width: "100%", flexWrap: "nowrap" }}>
                    <b>Người ở {(saved?.people.length ?? 0) + i + 1}{!saved && x.key === repKey ? " · Đại diện" : ""}</b>
                    {(saved || people.length > 1) ? <button type="button" className="btn ghost sm" onClick={() => setPeople(people.filter((p) => p.key !== x.key))}>Bỏ</button> : null}
                  </legend>
                  {!saved ? (
                    <label className="row" style={{ flexWrap: "nowrap" }}>
                      <input type="radio" name="l-rep" checked={x.key === repKey} onChange={() => setRepKey(x.key)} />
                      <span className="small">Khách đại diện: đứng tên hợp đồng{makeAcc ? ", được tạo tài khoản app" : ""}</span>
                    </label>
                  ) : null}
                  <label className="field"><span>Họ tên *</span><input className="input" value={x.name} onChange={(e) => setPerson(x.key, { name: e.target.value })} /></label>
                  <label className="field"><span>Số điện thoại (không bắt buộc){!saved && x.key === repKey && makeAcc ? ", có số thì tạo tài khoản app" : ""}</span><input className="input" inputMode="tel" value={x.phone} onChange={(e) => setPerson(x.key, { phone: e.target.value })} /></label>
                  <label className="field"><span>Giấy tờ</span>
                    <Combo value={x.idType} options={ID_TYPES} label={`Giấy tờ người ở ${i + 1}`} onChange={(k) => setPerson(x.key, { idType: k, idNo: "", photos: {} })} /></label>
                  <div className="row" style={{ alignItems: "flex-start" }}>
                    {x.idType === "passport" ? <label className="field" style={{ flex: "1 1 150px" }}><span>Quốc tịch *</span><input className="input" value={x.nationality} onChange={(e) => setPerson(x.key, { nationality: e.target.value })} placeholder="VD: Hàn Quốc" /></label> : null}
                    <label className="field" style={{ flex: "1 1 150px" }}><span>Số {ID_NAME[x.idType]} *</span>
                      <input className="input num" inputMode={x.idType === "passport" ? "text" : "numeric"} autoCapitalize="characters" value={x.idNo}
                        onChange={(e) => setPerson(x.key, { idNo: x.idType === "passport" ? e.target.value.toUpperCase() : e.target.value.replace(/[^\d\s]/g, "") })}
                        placeholder={x.idType === "passport" ? "VD: M12345678" : "12 chữ số"} /></label>
                  </div>
                  <div className="row" style={{ alignItems: "flex-start" }}>
                    {ID_PHOTOS[x.idType].map((ph) => (
                      <label key={ph.label} className="field" style={{ flex: "1 1 150px" }}><span>Ảnh {ph.text.toLowerCase()}{ph.required ? " *" : " (nếu có)"}</span>
                        <input className="input" type="file" accept="image/*" onChange={(e) => setPerson(x.key, { photos: { ...x.photos, [ph.label]: e.target.files?.[0] ?? null } })} />
                        {x.photos[ph.label] ? <small className="muted">{x.photos[ph.label]!.name}</small> : null}</label>
                    ))}
                  </div>
                </fieldset>
              ))}
              {maxPeople == null || (saved?.people.length ?? 0) + people.length < maxPeople
                ? <button type="button" className="btn secondary sm" onClick={() => { const p = newPerson(); setPeople([...people, p]); if (!people.length && !saved) setRepKey(p.key); }}>+ Thêm người ở</button>
                : <small className="muted">Đã đủ số người tối đa của phòng ({maxPeople}).</small>}
              {!saved ? (
                <>
                  <label className="row" style={{ flexWrap: "nowrap", alignItems: "flex-start" }}>
                    <input type="checkbox" checked={makeAcc} onChange={(e) => setMakeAcc(e.target.checked)} style={{ marginTop: 4 }} />
                    <span className="small">Tạo tài khoản app cho khách đại diện nếu có số điện thoại (đăng nhập bằng SĐT, nhận phiếu thu, xem hoá đơn, gửi phản ánh). Không có số điện thoại thì app bỏ qua bước này.</span>
                  </label>
                  {makeAcc ? (
                    <label className="field"><span>Mật khẩu tạm cho khách</span>
                      <div className="row" style={{ flexWrap: "nowrap" }}>
                        <input className="input mono" value={accPw} onChange={(e) => setAccPw(e.target.value)} minLength={6} />
                        <button type="button" className="btn secondary sm" onClick={() => setAccPw(tempPassword())}>Tạo mới</button>
                      </div></label>
                  ) : null}
                </>
              ) : null}
              {people.length ? (
                <label className="row" style={{ flexWrap: "nowrap", alignItems: "flex-start" }}>
                  <input type="checkbox" checked={tConsent} onChange={(e) => setTConsent(e.target.checked)} style={{ marginTop: 4 }} />
                  <span className="small">Khách đã được thông báo và đồng ý để công ty lưu số và ảnh CCCD / hộ chiếu nhằm quản lý lưu trú, khai báo tạm trú, lập hợp đồng.</span>
                </label>
              ) : null}
            </section>
          ) : null}

          {step === 1 ? (
            <section className="stack" aria-label="Hợp đồng">
              <ContractTerm idPrefix="l-c" start={cStart} end={cEnd} onStart={setCStart} onEnd={setCEnd} />
              <div className="row" style={{ alignItems: "flex-start" }}>
                <label className="field" style={{ flex: "1 1 150px" }}><span>Giá thuê / tháng *</span><input className="input num" inputMode="decimal" value={cRent} onChange={(e) => setCRent(e.target.value)} /></label>
                <label className="field" style={{ flex: "1 1 150px" }}><span>Tiền cọc</span><input className="input num" inputMode="decimal" value={cDep} onChange={(e) => setCDep(e.target.value)} /></label>
              </div>
              {room.rent_mode === "thang" ? <UnitPriceFields buildingId={building.id} value={prices} onChange={setPrices} idPrefix="l-p" /> : null}
              {room.rent_mode === "thang" ? <BillingDayField id="l-bill" value={billDay} onChange={setBillDay} /> : null}
              <label className="field"><span>File hợp đồng{saved?.files ? ` (đã có ${saved.files} file, thêm nếu cần)` : " * (ảnh chụp hoặc PDF)"}</span>
                <input className="input" type="file" multiple accept="image/*,application/pdf" onChange={(e) => setFContract([...(e.target.files ?? [])])} />
                {fContract.length ? <small className="muted">{fContract.map((f) => f.name).join(", ")}</small> : null}</label>
              <small className="muted">Bấm "Lưu và tiếp" để lưu khách, ảnh CCCD và hợp đồng. Thoát giữa chừng thì mở lại phòng để làm tiếp.</small>
            </section>
          ) : null}

          {step === 2 && cid ? (
            <section className="stack" aria-label="Xe và số điện">
              {room.rent_mode === "thang" ? (
                <>
                  {saved?.elec != null ? <div className="ok-box small">Số điện đầu kỳ đã lưu: <b>{Number(saved.elec).toLocaleString("vi-VN")}</b>{saved.elecAt ? ` · ${ddmmyyyy(saved.elecAt.slice(0, 10))}` : ""}. Chụp lại nếu cần sửa.</div> : null}
                  <ElecStartField buildingId={building.id} value={elecStart} onChange={setElecStart} idPrefix="l-e" />
                </>
              ) : null}
              <VehiclesPanel contractId={cid} active canEdit onChanged={() => undefined} />
            </section>
          ) : null}

          {step === 3 && cid ? (
            <section className="stack" aria-label="Hiện trạng phòng">
              <FileGallery owner={{ kind: "hien_trang", buildingId: building.id, contractId: cid }} title={`Ảnh hiện trạng phòng * (ít nhất ${MIN_PHOTOS})`}
                hint="Chụp toàn cảnh phòng, nội thất, thiết bị và chỗ trầy xước, hư hỏng nếu có. Khách xem được trong app. Ảnh tự xoá khi tất toán cọc, ghi chú được giữ lại."
                canUpload canDelete pdf={false} onCount={setHCount} />
              <label className="field"><span>Hiện trạng phòng và nội thất *</span>
                <textarea className="input" rows={5} value={hNote} onChange={(e) => setHNote(e.target.value)}
                  placeholder={"VD: Tường sạch, sàn gỗ trầy nhẹ gần cửa sổ.\nNội thất: 1 giường 1m6 + nệm, 1 tủ áo, 1 máy lạnh Daikin, 1 tủ lạnh, rèm cửa.\nChìa khoá: 2 chìa phòng, 1 thẻ từ."} /></label>
              <small className="muted">Khách đại diện xem được ảnh và ghi chú này trong tài khoản app.</small>
            </section>
          ) : null}

          {step === 4 && cid ? (
            <section className="stack" aria-label="Phiếu thu">
              {cred ? (
                <div className="card stack lease-saved">
                  <b>Tài khoản app của khách đại diện</b>
                  <div className="copybox">{cred}</div>
                  <button type="button" className="btn secondary sm" onClick={async () => { if (await copyText(cred)) toast("Đã copy."); }}>Copy tin nhắn gửi khách</button>
                </div>
              ) : null}
              <div className="lease-lines" role="group" aria-label="Các khoản thu">
                {lines.map((l) => (
                  <div key={l.key} className="lease-line">
                    <span className={`tag k-${l.k}`}>{l.k === "coc" ? "Cọc" : l.k === "phong" ? "Phòng" : "Khác"}</span>
                    <input className="input" aria-label="Tên khoản" value={l.label} disabled={paid} onChange={(e) => setLines(lines.map((x) => (x.key === l.key ? { ...x, label: e.target.value } : x)))} />
                    <input className="input num" aria-label="Số tiền" inputMode="decimal" value={l.amount} disabled={paid} onChange={(e) => setLines(lines.map((x) => (x.key === l.key ? { ...x, amount: e.target.value } : x)))} />
                    {!paid ? <button type="button" className="btn ghost sm" aria-label={`Bỏ dòng ${l.label}`} onClick={() => setLines(lines.filter((x) => x.key !== l.key))}>✕</button> : null}
                  </div>
                ))}
                {!paid ? (
                  <div className="row">
                    {!lines.some((l) => l.k === "coc") ? <button type="button" className="btn secondary sm" onClick={() => setLines([newLine("coc", "Tiền cọc", saved?.deposit ? fmt(saved.deposit) : ""), ...lines])}>+ Tiền cọc</button> : null}
                    <button type="button" className="btn secondary sm" onClick={() => setLines([...lines, newLine("phong", "Tiền phòng")])}>+ Tiền phòng</button>
                    <button type="button" className="btn secondary sm" onClick={() => setLines([...lines, newLine("khac", "")])}>+ Khoản khác</button>
                  </div>
                ) : null}
              </div>
              <label className="field"><span>Thu tiền phòng đến hết tháng</span>
                <Combo value={prepaidTo} options={months.map((m) => [m, `Tháng ${mmyyyy(m)}`] as const)} label="Thu tiền phòng đến hết tháng" disabled={paid} onChange={setPrepaidTo} />
                <small className="muted">Hoá đơn tự động bắt đầu từ tháng {mmyyyy(addMonths(prepaidTo || startMonth, 1))}.</small></label>
              <div className="lease-total"><span>Tổng phiếu</span><b className="num">{vnd(total)}</b></div>
              {dirty && !paid ? (
                <button type="button" className="btn block" disabled={busy} onClick={() => void saveBill()}>{busy ? "Đang lập…" : bill ? "Cập nhật phiếu và mã QR" : "Lập phiếu thu và mã QR"}</button>
              ) : bill && bank ? (
                <PayQR bank={bank} amount={Number(bill.amount)} code={bill.pay_code} maxLen={50} toast={toast} note="Khách chuyển đúng số tiền và nội dung, app tự ghi nhận và chuyển phòng Đang cho thuê." />
              ) : bill && bank === null ? <div className="error-box">{NO_BANK_MSG}</div> : null}
              {bill && !paid ? (
                <>
                  <div className="ai-wait small" role="status"><i /><i /><i /> Đang chờ tiền về, app tự kiểm tra mỗi 5 giây</div>
                  <button type="button" className="btn secondary block" disabled={busy} onClick={() => void confirmPaid()}>Đã nhận đủ chuyển khoản (khách chuyển sai nội dung)</button>
                  {isLeadUp ? <button type="button" className="btn secondary block" disabled={busy} onClick={() => void confirmPaid(true)}>Đã nhận đủ tiền mặt</button> : null}
                  <small className="muted">{isLeadUp ? "" : "Khách trả tiền mặt thì báo lead sale ghi nhận. "}Xác nhận tay thì Kế toán đối soát lại trong mục Báo cáo → Đối soát.</small>
                </>
              ) : null}
            </section>
          ) : null}

          {err ? <div className="error-box" role="alert">{err}</div> : null}
          {step < 4 ? (
            <div className="row lease-nav">
              {step > 0 ? <button type="button" className="btn ghost" disabled={busy} onClick={() => { setErr(null); setStep(step - 1); }}>Quay lại</button> : <span />}
              <button type="button" className="btn" disabled={busy} onClick={next}>{busy ? "Đang lưu…" : step === 1 ? "Lưu và tiếp" : "Tiếp"}</button>
            </div>
          ) : null}
          {cid && !paid ? (
            confirmCancel ? (
              <div className="row">
                <span className="small" style={{ flex: 1 }}>Huỷ hồ sơ cho thuê phòng {room.code}? Phiếu thu chưa trả cũng huỷ.</span>
                <button type="button" className="btn secondary sm" onClick={() => setConfirmCancel(false)}>Giữ lại</button>
                <button type="button" className="btn danger sm" disabled={busy} onClick={() => void cancelLease()}>Huỷ hồ sơ</button>
              </div>
            ) : <button type="button" className="btn ghost" style={{ color: "var(--danger)" }} onClick={() => setConfirmCancel(true)}>Huỷ hồ sơ</button>
          ) : null}
        </div>
      )}
    </Sheet>
  );
}
