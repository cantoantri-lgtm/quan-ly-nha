-- 147: sửa số tiền từng khoản của hoá đơn khi app tính sai (anh Trí 05/12/2026).
-- - Bắt buộc ghi lý do (ít nhất 5 ký tự); lý do, người sửa, giờ sửa, số app tính chỉ xem nội bộ.
-- - Khách chỉ thấy số tiền mới và diễn giải (customer_invoices bỏ các khoá nội bộ).
-- - Lập lại hoá đơn (ghi điện, tạo hoá đơn tháng) giữ khoản đã sửa nếu số app tính của khoản đó không đổi;
--   số app tính đổi (vd. sửa lại chỉ số điện) thì bỏ phần sửa, dùng số mới.
-- - Xuất hoá đơn GTGT dùng số tiền đã sửa, cách trình bày không đổi.
-- Khoá nội bộ trên mỗi dòng: edited (true), auto (số app tính), note (lý do), by, at.

-- Tính lại một dòng theo số tiền đã gồm thuế
create or replace function public.invoice_line_amount(p_line jsonb, p_amount numeric) returns jsonb
language sql immutable set search_path = public as $$
  select p_line || jsonb_build_object('amount', p_amount,
           'pre', round(p_amount / (1 + coalesce((p_line->>'rate')::numeric, 0) / 100)),
           'vat', p_amount - round(p_amount / (1 + coalesce((p_line->>'rate')::numeric, 0) / 100)))
$$;

-- Dòng app vừa tính + phần sửa tay còn đúng + dòng điều chỉnh tổng của sale
create or replace function public.invoice_keep_edits(p_new jsonb, p_old jsonb) returns jsonb
language sql stable set search_path = public as $$
  select coalesce((
    select jsonb_agg(coalesce(
             (select public.invoice_line_amount(n, (o->>'amount')::numeric)
                     || jsonb_strip_nulls(jsonb_build_object('detail', o->'detail', 'edited', true, 'auto', n->'amount',
                                                             'note', o->'note', 'by', o->'by', 'at', o->'at'))
                from jsonb_array_elements(coalesce(p_old, '[]'::jsonb)) o
               where jsonb_typeof(o) = 'object' and (o->>'edited')::boolean is true
                 and o->>'k' = n->>'k' and o->>'label' = n->>'label'
                 and (o->>'auto')::numeric = (n->>'amount')::numeric
               limit 1), n) order by ord)
      from jsonb_array_elements(coalesce(p_new, '[]'::jsonb)) with ordinality as e(n, ord)), '[]'::jsonb)
    || public.invoice_adj_lines(p_old)
$$;

-- p_items: [{k, label, amount, detail}] – chỉ các dòng muốn sửa (hoặc trả về số app tính)
create or replace function public.invoice_edit_lines(p_invoice uuid, p_items jsonb, p_reason text, p_notify boolean default true)
returns numeric language plpgsql security definer set search_path = public as $$
declare i public.invoices; nl jsonb := '[]'::jsonb; x jsonb; it jsonb; amt numeric; au numeric; total numeric;
  who text; rm text; bc text; u uuid; tid uuid; n int := 0; changes text := '';
  rs text := btrim(coalesce(p_reason, ''));
  stamp text := to_char(now() at time zone 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY HH24:MI');
begin
  select * into i from public.invoices where id = p_invoice for update;
  if not found then raise exception 'Không tìm thấy hoá đơn'; end if;
  if not (public.is_payer() or public.can_manage_building(i.building_id) or public.can_edit_building(i.building_id)) then
    raise exception 'Chỉ Sale phụ trách toà, Giám sát, Kế toán hoặc Quản lý sửa hoá đơn';
  end if;
  if i.status <> 'chua_thu' then raise exception 'Hoá đơn đã thu hoặc đã huỷ, không sửa được'; end if;
  if jsonb_typeof(coalesce(p_items, 'null'::jsonb)) <> 'array' then raise exception 'Danh sách khoản sửa không hợp lệ'; end if;
  select full_name into who from public.profiles where id = auth.uid();

  for x in select v from jsonb_array_elements(coalesce(i.lines, '[]'::jsonb)) v loop
    it := null;
    if jsonb_typeof(x) = 'object' and x->>'k' <> 'dieu_chinh' then
      select p into it from jsonb_array_elements(p_items) p
       where p->>'k' = x->>'k' and p->>'label' = x->>'label' limit 1;
    end if;
    if it is null then nl := nl || jsonb_build_array(x); continue; end if;
    amt := round((it->>'amount')::numeric);
    if amt is null or amt < 0 then raise exception 'Số tiền khoản "%" không hợp lệ', x->>'label'; end if;
    au := coalesce((x->>'auto')::numeric, (x->>'amount')::numeric);
    if amt = (x->>'amount')::numeric and coalesce(it->>'detail', x->>'detail', '') = coalesce(x->>'detail', '') then
      nl := nl || jsonb_build_array(x); continue;
    end if;
    n := n + 1;
    changes := changes || case when changes = '' then '' else '; ' end || (x->>'label') || ' '
               || to_char((x->>'amount')::numeric, 'FM999G999G999G999') || ' → ' || to_char(amt, 'FM999G999G999G999');
    if amt = au then
      -- Về đúng số app tính: bỏ dấu sửa (diễn giải mới, nếu có, vẫn giữ)
      nl := nl || jsonb_build_array(public.invoice_line_amount(x - 'edited' - 'auto' - 'note' - 'by' - 'at', amt)
              || case when it ? 'detail' then jsonb_build_object('detail', nullif(btrim(it->>'detail'), '')) else '{}'::jsonb end);
    else
      nl := nl || jsonb_build_array(public.invoice_line_amount(x, amt)
              || jsonb_build_object('edited', true, 'auto', au, 'note', left(rs, 200), 'by', coalesce(who, ''), 'at', stamp)
              || case when it ? 'detail' then jsonb_build_object('detail', nullif(btrim(it->>'detail'), '')) else '{}'::jsonb end);
    end if;
  end loop;

  if n = 0 then return i.amount; end if;
  if char_length(rs) < 5 then raise exception 'Ghi lý do điều chỉnh (ít nhất 5 ký tự)'; end if;
  total := public.invoice_lines_sum(nl, 'amount');
  perform set_config('app.invoice_refresh', '1', true);
  update public.invoices set lines = nl, amount = total, vat_amount = public.invoice_lines_sum(nl, 'vat') where id = i.id;
  perform set_config('app.invoice_refresh', '', true);

  select r.code, b.code, c.tenant_id into rm, bc, tid from public.contracts c join public.rooms r on r.id = c.room_id join public.buildings b on b.id = c.building_id where c.id = i.contract_id;
  for u in select id from public.payer_ids() id where id <> auth.uid() loop
    perform public.notify(u, 'nhac_thu_tien', 'Hoá đơn được sửa chi tiết · ' || bc || ' P.' || rm,
      coalesce(who, 'Nhân viên') || ': ' || left(changes, 160) || ' · ' || left(rs, 120),
      'building', i.building_id, 'inv-edit-' || i.id || '-' || extract(epoch from now())::bigint || '-' || u);
  end loop;
  if p_notify and i.amount is distinct from total then
    for u in select cp.id from public.customer_profiles cp where cp.tenant_id = tid loop
      perform public.notify(u, 'khac', 'Hoá đơn tháng ' || to_char(i.period, 'MM/YYYY') || ' đã cập nhật',
        'Phòng ' || rm || ': ' || to_char(total, 'FM999G999G999G999') || ' đ. Mở mục Thanh toán để xem chi tiết và quét mã QR.',
        'bill', i.id, 'inv-cus-' || i.id || '-' || extract(epoch from now())::bigint);
    end loop;
  end if;
  return total;
end $$;
revoke execute on function public.invoice_edit_lines(uuid, jsonb, text, boolean) from public, anon;
grant execute on function public.invoice_edit_lines(uuid, jsonb, text, boolean) to authenticated;

do $$
declare d text; d2 text;
begin
  -- Lập hoá đơn tháng: giữ khoản đã sửa tay
  select pg_get_functiondef('public.generate_monthly_invoices(date)'::regprocedure) into d;
  d2 := replace(d,
    'set lines = excluded.lines || public.invoice_adj_lines(public.invoices.lines), amount = excluded.amount + public.invoice_lines_sum(public.invoice_adj_lines(public.invoices.lines), ''amount''), vat_amount = excluded.vat_amount',
    'set lines = public.invoice_keep_edits(excluded.lines, public.invoices.lines), amount = public.invoice_lines_sum(public.invoice_keep_edits(excluded.lines, public.invoices.lines), ''amount''), vat_amount = public.invoice_lines_sum(public.invoice_keep_edits(excluded.lines, public.invoices.lines), ''vat'')');
  if d2 = d then raise exception 'generate_monthly_invoices đổi khác dự kiến'; end if;
  execute d2;

  -- Ghi điện xong cập nhật hoá đơn: giữ khoản đã sửa tay
  select pg_get_functiondef('public.tg_room_elec_refresh()'::regprocedure) into d;
  d2 := replace(d, 'l := public.invoice_lines(i.contract_id, per) || public.invoice_adj_lines(i.lines);',
                   'l := public.invoice_keep_edits(public.invoice_lines(i.contract_id, per), i.lines);');
  if d2 = d then raise exception 'tg_room_elec_refresh đổi khác dự kiến'; end if;
  execute d2;

  -- Khách không thấy lý do sửa, người sửa, số app tính
  select pg_get_functiondef('public.customer_invoices(uuid)'::regprocedure) into d;
  d2 := replace(d, 'else x - ''by'' - ''at'' end', 'else x - ''by'' - ''at'' - ''note'' - ''auto'' - ''edited'' end');
  if d2 = d then raise exception 'customer_invoices đổi khác dự kiến'; end if;
  execute d2;
end $$;
