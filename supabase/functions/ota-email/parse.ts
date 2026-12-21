// Đọc email đặt phòng của ezCloud (no-reply@ezcloud.vn), kể cả bản được chuyển tiếp (Fwd).
// Mẫu email: "New Booking" / "Cancelled Booking" / "Modified Booking" - <OTA> cho <khách> <mã>.

export type Night = { date: string; amount: number };
export type RoomLine = { room_type: string; room_code: string | null; rate_plan: string | null; guest: string | null; adults: number | null; children: number | null; infants: number | null; nights: Night[] };
export type Parsed = {
  kind: "moi" | "sua" | "huy";
  code: string;
  ota: string | null;
  hotel: string | null;
  status_text: string | null;
  guest_name: string | null;
  guest_email: string | null;
  checkin: string | null;
  checkout: string | null;
  guests: number | null;
  rooms: number | null;
  nights: number | null;
  booked_at: string | null;
  note: string | null;
  room_lines: RoomLine[];
  subtotal: number | null;
  fees: number | null;
  discount: number | null;
  total: number | null;
  commission: number | null;
  currency: string;
  pay?: PayHint;
};

/** Gợi ý cách thanh toán đọc từ email (SQL 168). mode null: email có ghi nhưng không chắc, sale tự kiểm tra. */
export type PayHint = { mode: "tai_quay" | "nen_tang" | null; text: string } | null;

/** ezCloud: "ota collect" / "Payment Collect: OTA" (Trip.com, Expedia…); Booking.com: "Chính sách Đặt cọc: …" */
export function payHintEz(flat: string): PayHint {
  if (/Payment Collect\s*:\s*OTA\b|\bota collect\b/i.test(flat)) return { mode: "nen_tang", text: "Nền tảng thu tiền khách (ota collect)" };
  if (/Payment Collect\s*:\s*(Hotel|Property)\b|\bhotel collect\b/i.test(flat)) return { mode: "tai_quay", text: "Khách trả tại khách sạn (hotel collect)" };
  const dep = flat.match(/Chính sách Đặt cọc\s*:\s*(.*?)\s*(?:Chính sách hủy|Chính sách huỷ|Tổng tạm tính|$)/i)?.[1]?.trim();
  if (dep && /Không cần thanh toán trước/i.test(dep)) return { mode: "tai_quay", text: "Không cần thanh toán trước: khách trả lúc nhận phòng" };
  if (dep && /Payments? by Booking|Booking\.com (?:thu|đã thu)|đã thanh toán/i.test(dep)) return { mode: "nen_tang", text: `Chính sách đặt cọc: ${dep.slice(0, 120)}` };
  if (dep) return { mode: null, text: `Chính sách đặt cọc: ${dep.slice(0, 120)}. Kiểm tra trên extranet` };
  return null;
}

const ENT: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };

/** HTML → các dòng chữ (mỗi khối / ô bảng một dòng) */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    // khối và ô bảng: xuống dòng; thẻ chữ (a, span, b…): bỏ hẳn để "5026266476</a>_OW8C40" không bị tách
    .replace(/<\/?(p|div|tr|td|th|li|ul|ol|h[1-6]|table|tbody|thead|section|header|footer|center|blockquote)\b[^>]*>/gi, "\n")
    .replace(/<\/?(a|span|b|strong|i|em|u|font|small|sup|sub|label)\b[^>]*>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") return String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
      return ENT[e.toLowerCase()] ?? m;
    });
}

const lines = (t: string) => t.split(/\r?\n/).map((l) => l.replace(/[ \t\u00a0]+/g, " ").trim()).filter(Boolean);
const money = (s: string | undefined) => (s == null ? null : Number(s.replace(/[.,\s]/g, "")) || 0);
const iso = (d: string, m: string, y: string) => `${y}-${m.padStart(2, "0")}-${d.padStart(2, "0")}`;
const DAY = "(?:Thứ\\s+\\S+|Chủ\\s+Nhật|CN)";

/** subject: "Fwd: New Booking - Booking.com cho PINAN ZHANG 5026266476_OW8C40" */
export function parseSubject(subject: string) {
  const s = subject.replace(/^\s*((fwd?|tv|re|chuyển tiếp)\s*:\s*)+/i, "").trim();
  const m = s.match(/^(New|Cancel(?:l)?ed|Modified|Amended|Updated|Changed)\s+Booking\s*-\s*(.+?)\s+cho\s+(.+?)\s+(\S+)\s*$/i);
  if (!m) return null;
  const k = m[1].toLowerCase();
  const kind: Parsed["kind"] = k.startsWith("new") ? "moi" : k.startsWith("cancel") ? "huy" : "sua";
  return { kind, ota: m[2].trim(), guest: m[3].trim(), code: m[4].trim() };
}

export function parseEzcloud(subject: string, html: string | null, text: string | null): Parsed | null {
  const sub = parseSubject(subject);
  const raw = html ? htmlToText(html) : (text ?? "");
  const L = lines(raw);
  const flat = L.join(" ");

  const codeM = flat.match(/Mã đặt phòng\s*:\s*(\S+)/i);
  const code = sub?.code ?? codeM?.[1];
  if (!code) return null;
  const headKind = flat.match(/\b(New|Cancel(?:l)?ed|Modified|Amended|Updated|Changed)\s+Booking\b/i)?.[1]?.toLowerCase();
  const kind: Parsed["kind"] = sub?.kind ?? (headKind ? (headKind.startsWith("new") ? "moi" : headKind.startsWith("cancel") ? "huy" : "sua") : "moi");

  // Khách sạn: dòng giữa tiêu đề "xxx Booking" và "Mã đặt phòng"
  const mi = L.findIndex((l) => /^Mã đặt phòng/i.test(l));
  const hotel = mi > 0 && !/Booking$/i.test(L[mi - 1]) ? L[mi - 1].slice(0, 120) : null;

  const range = flat.match(new RegExp(`${DAY},?\\s*(\\d{1,2})\\s+tháng\\s+(\\d{1,2}),?\\s*(\\d{4})\\s*[-–]\\s*${DAY},?\\s*(\\d{1,2})\\s+tháng\\s+(\\d{1,2}),?\\s*(\\d{4})`, "i"));
  const checkin = range ? iso(range[1], range[2], range[3]) : null;
  const checkout = range ? iso(range[4], range[5], range[6]) : null;

  const status_text = codeM ? flat.slice((codeM.index ?? 0) + codeM[0].length, range?.index ?? undefined).trim().slice(0, 80) || null : null;

  const cnt = flat.match(/(\d+)\s*khách\s*[.·•]\s*(\d+)\s*phòng\s*[.·•]\s*(\d+)\s*đêm/i);

  // Tên + email khách: các dòng ngay sau dòng "x khách . y phòng . z đêm"
  let guest_name: string | null = null, guest_email: string | null = null;
  const ci = L.findIndex((l) => /\d+\s*khách\s*[.·•]\s*\d+\s*phòng/i.test(l));
  if (ci >= 0) {
    for (let i = ci + 1; i < Math.min(L.length, ci + 4); i++) {
      const e = L[i].match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/);
      if (e) { guest_email = e[0]; if (!guest_name) { const rest = L[i].replace(e[0], "").trim(); if (rest) guest_name = rest; } break; }
      if (!guest_name) guest_name = L[i];
    }
  }
  if (!guest_name) guest_name = sub?.guest ?? null;

  const bk = flat.match(new RegExp(`Ngày đặt\\s+${DAY},?\\s*(\\d{1,2})\\s+tháng\\s+(\\d{1,2}),?\\s*(\\d{4})\\s+(\\d{1,2}:\\d{2}(?::\\d{2})?)`, "i"));
  const booked_at = bk ? `${iso(bk[1], bk[2], bk[3])}T${bk[4].length === 5 ? bk[4] + ":00" : bk[4].padStart(8, "0")}+07:00` : null;

  const note = flat.match(/Ghi chú\s+(?!:)(.*?)\s+(?:Xem thông tin thanh toán|Chi tiết)/i)?.[1]?.slice(0, 1000) ?? null;

  // Chi tiết từng phòng
  const room_lines: RoomLine[] = [];
  const di = L.findIndex((l) => /^Chi tiết$/i.test(l));
  // Đơn nhiều phòng: mỗi phòng một khối "<loại phòng> / MÃ + GIÁ / khách / người lớn / các đêm / Ghi chú: …".
  // Khối dừng ở "Tổng tạm tính" (không dừng ở "Ghi chú:" vì phòng nào cũng có, dừng ở đó sẽ mất các phòng sau).
  const end = L.findIndex((l, i) => i > di && /^Tổng tạm tính/i.test(l));
  if (di >= 0) {
    const sec = L.slice(di + 1, end > di ? end : undefined);
    let cur: RoomLine | null = null;
    let inNote = false;   // đang ở phần "Ghi chú:" của một phòng: bỏ qua tới mã phòng kế tiếp
    for (let i = 0; i < sec.length; i++) {
      const l = sec[i];
      const rc = l.match(/^([A-Z0-9_]{2,})\s*\+\s*(\S+)$/);
      if (/^Ghi chú\s*:/i.test(l)) { inNote = true; continue; }
      if (rc) {
        inNote = false;
        cur = { room_type: i > 0 ? sec[i - 1] : rc[1], room_code: rc[1], rate_plan: rc[2], guest: null, adults: null, children: null, infants: null, nights: [] };
        room_lines.push(cur);
        const g = sec[i + 1];
        if (g && !/Người lớn|tháng/i.test(g)) cur.guest = g;
        continue;
      }
      if (!cur || inNote) continue;
      const pax = l.match(/Người lớn\s*(\d+).*?Trẻ em\s*(\d+)(?:.*?Em bé\s*(\d+))?/i);
      if (pax) { cur.adults = +pax[1]; cur.children = +pax[2]; cur.infants = pax[3] != null ? +pax[3] : null; continue; }
      // ezCloud mới: mỗi số một dòng
      const p1 = l.match(/^(Người lớn|Trẻ em|Em bé)\s*:?\s*(\d+)$/i);
      if (p1) { const k = p1[1].toLowerCase(); if (k.startsWith("người")) cur.adults = +p1[2]; else if (k.startsWith("trẻ")) cur.children = +p1[2]; else cur.infants = +p1[2]; continue; }
      const nd = l.match(/^(\d{1,2})\s+tháng\s+(\d{1,2}),?\s*(\d{4})\b/i);
      if (nd) {
        let amt: number | null = null;
        for (let j = i; j < Math.min(sec.length, i + 4); j++) {
          if (j > i && /^\d{1,2}\s+tháng/i.test(sec[j])) break;
          const a = sec[j].match(/([\d.,]+)\s*(VND|VNĐ|đ)\b/i);
          if (a) { amt = money(a[1]); break; }
        }
        cur.nights.push({ date: iso(nd[1], nd[2], nd[3]), amount: amt ?? 0 });
      }
    }
  }

  const amt = (label: string) => money(flat.match(new RegExp(`${label}\\s*:?\\s*(-?[\\d.,]+)\\s*(?:VND|VNĐ)`, "i"))?.[1]);
  const currency = flat.match(/Tổng tiền\s*:?\s*[\d.,]+\s*(VND|VNĐ|USD)/i)?.[1]?.toUpperCase().replace("VNĐ", "VND") ?? "VND";

  return {
    kind, code, ota: sub?.ota ?? (flat.match(/\b(Booking\.com|Agoda|Expedia|Airbnb|Traveloka|Trip\.com)\b/i)?.[1] ?? null),
    hotel, status_text, guest_name, guest_email, checkin, checkout,
    guests: cnt ? +cnt[1] : null, rooms: cnt ? +cnt[2] : null, nights: cnt ? +cnt[3] : null,
    booked_at, note, room_lines,
    subtotal: amt("Tổng tạm tính"), fees: amt("Thuế phí áp dụng"), discount: amt("Khuyến mại"),
    total: amt("Tổng tiền"), commission: amt("Hoa hồng"), currency, pay: payHintEz(flat),
  };
}

// ---------------------------------------------------------------------------------------------
// Trip.com eBooking (noreply_htl@trip.com, auto_reservation@trip.com, Lodgingsupport@trip.com)
// Mẫu: "Booking no. #<số># accepted" (đơn mới), "Modification request accepted (booking no. #<số>#)" (đổi),
// "Cancellation request accepted (booking no. #<số>#)" (huỷ). Email khác (kích hoạt tài khoản, nhắc xác nhận,
// yêu cầu đổi chờ duyệt, trả lời yêu cầu đặc biệt…) bỏ qua.
// Cùng đơn này ezCloud cũng gửi với mã "<số>_OW8C40": index.ts ghép theo số đơn, không tạo đơn trùng.
// Tiền: email nhận đơn có giá phòng sau giảm (Final room rate) và tiền về (Your payout): doanh thu = giá phòng,
// hoa hồng = giá phòng − tiền về. Email đổi / huỷ chỉ có tiền về (Total Net Rate / Booking Amount): net.

export type TripParsed = Parsed & { net: number | null };
const MON: Record<string, string> = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
const num = (s: string | undefined | null) => (s == null ? null : Math.round(Number(s.replace(/,/g, ""))) || 0);

export function tripKind(subject: string): Parsed["kind"] | null {
  if (/^\s*Booking no\.?\s*#\d+#\s*accepted/i.test(subject)) return "moi";
  if (/^\s*Modification request accepted/i.test(subject)) return "sua";
  if (/^\s*Cancellation request accepted|canceled booking|cancelled booking/i.test(subject)) return "huy";
  return null;
}

/** null: không phải email đặt phòng (bỏ qua, không báo lỗi) */
export function parseTrip(subject: string, html: string | null, text: string | null): TripParsed | null {
  const kind = tripKind(subject);
  if (!kind) return null;
  const L = lines(text && text.length > 200 ? text : html ? htmlToText(html) : (text ?? ""));
  const flat = L.join(" ");
  const code = subject.match(/#(\d{8,20})#/)?.[1] ?? flat.match(/Reservation no\.?\s*(\d{8,20})/i)?.[1];
  if (!code) return null;

  // phần "New Booking" của email đổi đơn là thông tin sau khi đổi: lấy lần xuất hiện cuối
  const lastMatch = (re: RegExp) => { let m: RegExpExecArray | null, last: RegExpExecArray | null = null; const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"); while ((m = g.exec(flat))) last = m; return last; };
  const per = lastMatch(/Staying period:?\s*([A-Za-z]{3})[a-z]*\s+(\d{1,2}),\s*(\d{4})\s*[-–]\s*([A-Za-z]{3})[a-z]*\s+(\d{1,2}),\s*(\d{4})\s*\|\s*(\d+)\s*night/i);
  const d = (mo: string, dd: string, y: string) => { const m = MON[mo.toLowerCase()]; return m ? `${y}-${m}-${dd.padStart(2, "0")}` : null; };
  const checkin = per ? d(per[1], per[2], per[3]) : null;
  const checkout = per ? d(per[4], per[5], per[6]) : null;

  const gi = L.findIndex((l) => /^Guest Name:?$/i.test(l));
  const guest_name = gi >= 0 && L[gi + 1] ? L[gi + 1].slice(0, 120) : (flat.match(/Guest Name:?\s*([^\n]+?)\s+(?:Booking Amount|Room Type)/i)?.[1] ?? null);
  const rtRaw = lastMatch(/Room Type:?\s*(.+?)\s*\|\s*(\d+)\s*room\(s\)/i);
  const room_type = rtRaw ? rtRaw[1].replace(/\s+(?:Flexible|Non-?refundable|Free cancellation|Standard|Room Only|Breakfast|Prepay)\b.*$/i, "").trim().slice(0, 120) : null;
  const rate_plan = rtRaw ? rtRaw[1].slice((room_type ?? "").length).replace(/^[\s-]+/, "").slice(0, 160) || null : null;
  const rooms = rtRaw ? +rtRaw[2] : null;
  const adults = flat.match(/Guests \(estimated\):?\s*(\d+)\s*adult/i)?.[1];

  let total: number | null = null, commission: number | null = null, net: number | null = null;
  if (kind === "moi") {
    const fin = flat.match(/Final room rate \(incl\. taxes and fees\)\s*([\d.,]+)/i)?.[1];
    const pay = flat.match(/Your payout\s*VND\s*([\d.,]+)/i)?.[1];
    net = num(pay);
    total = num(fin) ?? net;
    commission = total != null && net != null ? Math.max(0, total - net) : null;
  } else {
    net = num(lastMatch(/(?:Booking Amount|Total Net Rate)\s*(?:VND\s*[\d.,]+\s*)?VND\s*([\d.,]+)/i)?.[1] ?? lastMatch(/Booking Amount\s*VND\s*([\d.,]+)/i)?.[1]);
    total = net; commission = null;
  }
  const note = flat.match(/Message from guest:\s*(.+?)\s+(?:The guest's original|View\s*<|Cancellation Policy)/i)?.[1]?.slice(0, 1000) ?? null;

  return {
    kind, code, ota: "Trip.com", hotel: flat.match(/(?:^|\s)(Neo Nestly[^.|]*?Hotel)\b/i)?.[1] ?? null,
    status_text: kind === "moi" ? "Trip.com: đã nhận đơn" : kind === "huy" ? "Trip.com: đã huỷ" : "Trip.com: đã đổi đơn",
    guest_name, guest_email: null, checkin, checkout,
    guests: adults ? +adults : null, rooms, nights: per ? +per[7] : null, booked_at: null, note,
    room_lines: room_type ? [{ room_type, room_code: null, rate_plan, guest: guest_name, adults: adults ? +adults : null, children: null, infants: null, nights: [] }] : [],
    subtotal: null, fees: null, discount: null, total, commission, currency: "VND", net,
    pay: /\bPrepa(?:y|id)\b/i.test(flat) ? { mode: "nen_tang", text: "Trip.com: khách trả trước (Prepay)" }
      : /Pay at (?:hotel|property)/i.test(flat) ? { mode: "tai_quay", text: "Trip.com: khách trả tại khách sạn" } : null,
  };
}

// ---------------------------------------------------------------------------------------------
// Tin nhắn khách (SQL 168)
// Booking.com: người gửi "<khách> gửi qua Booking.com <số đơn-…@guest.booking.com>", tiêu đề "Chúng tôi nhận được
//   tin nhắn này từ <khách>", thân: "Mã xác nhận: <số đơn>" … "<khách> đã nhắn:" <tin> "Trả lời" / "Chi tiết đặt phòng".
// Trip.com: người gửi "<khách> qua Trip.com <message-alerts@trip.com>", tiêu đề "Bạn nhận được một tin nhắn từ <khách>",
//   thân: "<khách> cho biết:" <tin, kèm bản dịch> "(Được dịch bởi Trip.com)". Thường không có số đơn: ghép theo tên khách.
export type GuestMsg = { channel: "Booking.com" | "Trip.com"; code: string | null; guest: string | null; text: string };

export function isGuestMsg(sender: string | null, subject: string) {
  return /guest\.booking\.com|message-alerts@trip\.com/i.test(sender ?? "")
    || /nhận được tin nhắn này từ|nhận được một tin nhắn từ|sent you a message|new message from/i.test(subject);
}

export function parseGuestMsg(sender: string | null, subject: string, html: string | null, text: string | null): GuestMsg | null {
  const L = lines(text && text.length > 40 ? text : html ? htmlToText(html) : (text ?? ""));
  const flat = L.join(" ");
  const trip = /trip\.com/i.test(sender ?? "") || /nhận được một tin nhắn từ/i.test(subject);
  const subjGuest = subject.match(/tin nhắn (?:này )?từ\s+(.+?)\s*$/i)?.[1]?.trim() ?? null;
  const cut = (arr: string[], stop: RegExp) => { const out: string[] = []; for (const l of arr) { if (stop.test(l)) break; out.push(l); } return out.join("\n").trim(); };
  if (!trip) {
    const code = flat.match(/Mã xác nhận\s*:\s*(\d{6,20})/i)?.[1] ?? flat.match(/Mã số đặt phòng\s*:\s*(\d{6,20})/i)?.[1]
      ?? (sender ?? "").match(/(\d{8,20})-[^@]*@guest\.booking\.com/i)?.[1] ?? null;
    const i = L.findIndex((l) => /(đã nhắn|wrote|said)\s*:\s*$/i.test(l));
    let msg = i >= 0 ? cut(L.slice(i + 1), /^(Trả lời|Reply|Chi tiết đặt phòng|Reservation details)$/i) : "";
    if (!msg) msg = flat.match(/(?:đã nhắn|wrote)\s*:\s*(.+?)\s+(?:Trả lời|Reply|Chi tiết đặt phòng)/i)?.[1] ?? "";
    const guest = i >= 0 ? L[i].replace(/\s*(đã nhắn|wrote|said)\s*:\s*$/i, "").trim() || subjGuest : subjGuest;
    return msg ? { channel: "Booking.com", code, guest, text: msg.slice(0, 1500) } : null;
  }
  const i = L.findIndex((l) => /(cho biết|says|said)\s*:\s*$/i.test(l));
  let msg = i >= 0 ? cut(L.slice(i + 1), /^\(?(Được dịch bởi Trip\.com|Translated by Trip\.com)\)?$|^(Reply|Phản hồi|Trả lời)$/i) : "";
  if (!msg) msg = flat.match(/cho biết\s*:\s*(.+?)\s*(?:\(Được dịch bởi|Phản hồi|Reply|$)/i)?.[1] ?? "";
  const guest = i >= 0 ? L[i].replace(/\s*(cho biết|says|said)\s*:\s*$/i, "").trim() || subjGuest : subjGuest;
  const code = flat.match(/\b(1\d{15})\b/)?.[1] ?? null;
  return msg ? { channel: "Trip.com", code, guest, text: msg.slice(0, 1500) } : null;
}

// ---------------------------------------------------------------------------------------------
// Email trực tiếp của Booking.com báo huỷ (SQL 169)
//  - "Booking.com - Đặt phòng đã hủy! (5683315464, Chủ Nhật, 29 tháng 11, 2026)" từ noreply@booking.com
//  - "Quý vị có khách yêu cầu hủy miễn phí" từ <số đơn>-…@property.booking.com, thân có "Mã số đặt phòng: <số>"
// Email Booking.com khác (hoá đơn, sao kê, hợp đồng…): bỏ qua.
export type BookingCancel = { code: string; request: boolean };

export function isBookingDirect(sender: string | null) {
  return /@(?:property\.)?booking\.com|noreply@booking\.com/i.test(sender ?? "") && !/guest\.booking\.com/i.test(sender ?? "");
}

export function parseBookingCancel(sender: string | null, subject: string, html: string | null, text: string | null): BookingCancel | null {
  const request = /yêu cầu h[uủ]y|yêu cầu huỷ|cancellation request|wants to cancel/i.test(subject);
  const done = /Đặt phòng đã h[uủ]y|đặt phòng đã huỷ|booking (?:has been )?cancel|cancellation\s*[—-]/i.test(subject);
  if (!request && !done) return null;
  const flat = lines(text && text.length > 40 ? text : html ? htmlToText(html) : (text ?? "")).join(" ");
  const code = subject.match(/\((\d{8,12})\s*,/)?.[1] ?? flat.match(/Mã số đặt phòng\s*:\s*(\d{8,12})/i)?.[1]
    ?? flat.match(/(?:Cancellation|Booking number|Reservation)\s*[—:-]?\s*(\d{8,12})/i)?.[1]
    ?? (sender ?? "").match(/(\d{8,12})-[^@]*@property\.booking\.com/i)?.[1] ?? null;
  return code ? { code, request: request && !done } : null;
}
