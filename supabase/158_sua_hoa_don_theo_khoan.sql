-- Sửa hoá đơn chưa thu theo 4 khoản, cùng form với Sửa phiếu thu (SQL 157), anh Trí chốt 11/12/2026:
--  * invoice_set_lines: Sale phụ trách toà, Giám sát, Kế toán, Quản lý nhập lại Tiền phòng, Tiền điện nước, Tiền dịch vụ khác, Thu khác
--    (thuế suất từng khoản; app tính trước thuế, tiền thuế). Thay toàn bộ dòng chi tiết. Hoá đơn đã sửa kiểu này không bị app tự tính lại
--    khi ghi số điện hay tạo hoá đơn hằng loạt. p_lines = null: bỏ phần sửa, về đúng số app tính.
--  * invoice_auto_lines: số app tính cho hoá đơn (để form gợi ý "App tính …").

create or replace function public.invoice_auto_lines(p_invoice uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare i public.invoices;
begin
  select * into i from public.invoices where id = p_invoice;
  if not found then raise exception 'Không tìm thấy hoá đơn'; end if;
  if not (public.is_payer() or public.perm_level('phong_tro') >= 1 or public.can_access_building(i.building_id)) then
    raise exception 'Bạn không xem được hoá đơn này';
  end if;
  return public.invoice_lines(i.contract_id, i.period);
end $$;

create or replace function public.invoice_set_lines(p_invoice uuid, p_lines jsonb, p_reason text) returns numeric
language plpgsql security definer set search_path = public as $$
declare i public.invoices; rs text := btrim(coalesce(p_reason, '')); who text; rm text; bc text; tid uuid; u uuid;
  stamp text := to_char(now() at time zone 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY HH24:MI');
  nl jsonb := '[]'; x jsonb; k text; a numeric; r numeric; pre numeric; total numeric := 0; parts text[] := '{}'; lbl text; msg text;
begin
  select * into i from public.invoices where id = p_invoice for update;
  if not found then raise exception 'Không tìm thấy hoá đơn'; end if;
  if not (public.is_payer() or public.perm_level('phong_tro') >= 2 or public.can_manage_building(i.building_id) or public.can_edit_building(i.building_id)) then
    raise exception 'Chỉ Sale phụ trách toà, Giám sát, Kế toán hoặc Quản lý sửa hoá đơn';
  end if;
  if i.status <> 'chua_thu' then raise exception 'Hoá đơn đã thu hoặc đã huỷ. Hoá đơn đã thu dùng nút Sửa phiếu thu.'; end if;
  if char_length(rs) < 5 then raise exception 'Ghi lý do sửa (ít nhất 5 ký tự)'; end if;
  select full_name into who from public.profiles where id = auth.uid();

  if p_lines is null then
    nl := public.invoice_lines(i.contract_id, i.period);
    msg := 'về đúng số app tính';
  else
    if jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 or jsonb_array_length(p_lines) > 8 then
      raise exception 'Cần từ 1 đến 8 khoản';
    end if;
    for x in select * from jsonb_array_elements(p_lines) loop
      k := x->>'k'; a := round((x->>'amount')::numeric); r := (x->>'rate')::numeric;
      lbl := left(btrim(coalesce(x->>'label', '')), 120);
      if k not in ('phong', 'dien', 'dich_vu', 'khac') then raise exception 'Loại khoản không hợp lệ'; end if;
      if a is null or a < 0 then raise exception 'Số tiền khoản không hợp lệ'; end if;
      if r is null or r not in (0, 5, 8, 10) then raise exception 'Thuế suất chỉ nhận 0, 5, 8 hoặc 10%%'; end if;
      if lbl = '' then raise exception 'Thiếu tên khoản'; end if;
      if a = 0 then continue; end if;
      pre := round(a / (1 + r / 100));
      nl := nl || jsonb_build_array(jsonb_build_object('k', k, 'label', lbl,
        'detail', nullif(left(btrim(coalesce(x->>'detail', '')), 120), ''), 'pre', pre, 'vat', a - pre, 'rate', r, 'amount', a,
        'fix', true, 'by', coalesce(who, ''), 'at', stamp, 'note', left(rs, 200)));
      total := total + a;
      parts := parts || (lbl || ' ' || to_char(a, 'FM999G999G999G999'));
    end loop;
    if total <= 0 then raise exception 'Tổng số tiền phải lớn hơn 0'; end if;
    msg := array_to_string(parts, ', ');
  end if;
  total := public.invoice_lines_sum(nl, 'amount');

  perform set_config('app.invoice_refresh', '1', true);
  update public.invoices set lines = nl, amount = total, vat_amount = public.invoice_lines_sum(nl, 'vat') where id = i.id;
  perform set_config('app.invoice_refresh', '', true);

  select r2.code, b.code, c.tenant_id into rm, bc, tid from public.contracts c join public.rooms r2 on r2.id = c.room_id join public.buildings b on b.id = c.building_id where c.id = i.contract_id;
  for u in select id from public.payer_ids() id where id <> auth.uid() loop
    perform public.notify(u, 'nhac_thu_tien', 'Hoá đơn được sửa chi tiết · ' || bc || ' P.' || rm,
      coalesce(who, 'Nhân viên') || ': ' || left(msg, 160) || ' · ' || left(rs, 120),
      'building', i.building_id, 'inv-set-' || i.id || '-' || extract(epoch from now())::bigint || '-' || u);
  end loop;
  if i.finalized_at is not null and i.amount is distinct from total then
    for u in select cp.id from public.customer_profiles cp where cp.tenant_id = tid loop
      perform public.notify(u, 'khac', 'Hoá đơn tháng ' || to_char(i.period, 'MM/YYYY') || ' đã cập nhật',
        'Phòng ' || rm || ': ' || to_char(total, 'FM999G999G999G999') || ' đ. Mở mục Thanh toán để xem chi tiết và quét mã QR.',
        'bill', i.id, 'inv-cus-' || i.id || '-' || extract(epoch from now())::bigint);
    end loop;
  end if;
  return total;
end $$;
revoke execute on function public.invoice_set_lines(uuid, jsonb, text), public.invoice_auto_lines(uuid) from public, anon;
grant execute on function public.invoice_set_lines(uuid, jsonb, text), public.invoice_auto_lines(uuid) to authenticated;

-- hoá đơn đã sửa theo khoản: không tự tính lại khi ghi số điện / tạo hoá đơn hằng loạt
do $$
declare d text; a text;
begin
  d := pg_get_functiondef('public.tg_room_elec_refresh()'::regprocedure);
  a := 'and inv.status = ''chua_thu'' loop';
  if position(a in d) = 0 then raise exception 'Không tìm thấy đoạn cần sửa trong tg_room_elec_refresh'; end if;
  execute replace(d, a, 'and inv.status = ''chua_thu'' and not coalesce(inv.lines @> ''[{"fix":true}]'', false) loop');

  d := pg_get_functiondef('public.generate_monthly_invoices(date)'::regprocedure);
  a := 'where public.invoices.status = ''chua_thu'';';
  if position(a in d) = 0 then raise exception 'Không tìm thấy đoạn cần sửa trong generate_monthly_invoices'; end if;
  execute replace(d, a, 'where public.invoices.status = ''chua_thu'' and not coalesce(public.invoices.lines @> ''[{"fix":true}]'', false);');
end $$;
