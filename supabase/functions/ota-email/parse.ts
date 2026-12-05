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
};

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

const lines = (t: string) => t.split(/\r?\n/).map((l) => l.replace(/[ \t ]+/g, " ").trim()).filter(Boolean);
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
  const end = L.findIndex((l, i) => i > di && /^(Ghi chú\s*:|Tổng tạm tính)/i.test(l));
  if (di >= 0) {
    const sec = L.slice(di + 1, end > di ? end : undefined);
    let cur: RoomLine | null = null;
    for (let i = 0; i < sec.length; i++) {
      const l = sec[i];
      const rc = l.match(/^([A-Z0-9_]{2,})\s*\+\s*(\S+)$/);
      if (rc) {
        cur = { room_type: i > 0 ? sec[i - 1] : rc[1], room_code: rc[1], rate_plan: rc[2], guest: null, adults: null, children: null, infants: null, nights: [] };
        room_lines.push(cur);
        const g = sec[i + 1];
        if (g && !/Người lớn|tháng/i.test(g)) cur.guest = g;
        continue;
      }
      if (!cur) continue;
      const pax = l.match(/Người lớn\s*(\d+).*?Trẻ em\s*(\d+)(?:.*?Em bé\s*(\d+))?/i);
      if (pax) { cur.adults = +pax[1]; cur.children = +pax[2]; cur.infants = pax[3] != null ? +pax[3] : null; continue; }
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
    total: amt("Tổng tiền"), commission: amt("Hoa hồng"), currency,
  };
}
