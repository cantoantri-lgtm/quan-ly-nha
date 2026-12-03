-- 138: (1) Tiền điện bỏ số lẻ: kWh = phần nguyên số cuối − phần nguyên số đầu (anh Trí chốt 03/12/2026).
--      Bảng điện nước toà dùng đơn giá theo hợp đồng (SQL 134).
--      (2) Điều chỉnh hoá đơn có nhóm lý do (p_cat) để thống kê; báo khách khi sale chốt số tiền.
--      (3) Khách xem chi tiết hoá đơn: dòng điều chỉnh chỉ hiện nhóm lý do, không hiện ghi chú nội bộ, người sửa.

-- (1) invoice_lines, room_utility_month
do $$
declare d text; d2 text;
begin
  select pg_get_functiondef('public.invoice_lines(uuid, date)'::regprocedure) into d;
  d2 := replace(d, 'e.end_reading > e.start_reading', 'floor(e.end_reading) > floor(e.start_reading)');
  d2 := replace(d2, 'to_char(e.end_reading - e.start_reading, ''FM999999990.9'')', 'to_char(floor(e.end_reading) - floor(e.start_reading), ''FM999999990'')');
  d2 := replace(d2, 'to_char(e.start_reading, ''FM999999990.9'')', 'to_char(floor(e.start_reading), ''FM999999990'')');
  d2 := replace(d2, 'to_char(e.end_reading, ''FM999999990.9'')', 'to_char(floor(e.end_reading), ''FM999999990'')');
  d2 := replace(d2, '(e.end_reading - e.start_reading) * ep', '(floor(e.end_reading) - floor(e.start_reading)) * ep');
  if position('(floor(e.end_reading) - floor(e.start_reading)) * ep' in d2) = 0 or position('FM999999990.9' in d2) > 0 then
    raise exception 'Không sửa được invoice_lines';
  end if;
  execute d2;

  select pg_get_functiondef('public.room_utility_month(uuid, date)'::regprocedure) into d;
  d2 := replace(d, 'e.end_reading - e.start_reading, e.note', 'floor(e.end_reading) - floor(e.start_reading), e.note');
  d2 := replace(d2, 'pr.ep, round((e.end_reading - e.start_reading) * pr.ep)',
                    'coalesce(c.elec_price, pr.ep), round((floor(e.end_reading) - floor(e.start_reading)) * coalesce(c.elec_price, pr.ep))');
  d2 := replace(d2, 'pr.wp, case when c.id is null then null else pr.wp *', 'coalesce(c.water_price, pr.wp), case when c.id is null then null else coalesce(c.water_price, pr.wp) *');
  if (length(d2) - length(replace(d2, 'floor(e.end_reading)', ''))) / length('floor(e.end_reading)') <> 2 or position('coalesce(c.water_price' in d2) = 0 then
    raise exception 'Không sửa được room_utility_month';
  end if;
  execute d2;
end $$;

-- (2) invoice_adjust có nhóm lý do và báo khách
create or replace function public.adjust_cat_label(p text) returns text language sql immutable as $$
  select case p when 'so_dien' then 'Số điện' when 'vao_giua_thang' then 'Khách vào giữa tháng' when 'tra_phong' then 'Khách trả phòng'
    when 'thoa_thuan' then 'Giá thoả thuận' when 'tien_du' then 'Trừ tiền dư tháng trước' when 'bo_sung_phi' then 'Bổ sung phí'
    when 'khac' then 'Khác' end
$$;

drop function if exists public.invoice_adjust(uuid, numeric, text);
create or replace function public.invoice_adjust(p_invoice uuid, p_total numeric, p_reason text, p_cat text default null, p_notify boolean default true)
returns numeric language plpgsql security definer set search_path = public as $$
declare i public.invoices; base jsonb; auto numeric; delta numeric; nl jsonb; who text; rm text; bc text; u uuid; tid uuid;
  rs text := btrim(coalesce(p_reason, '')); cl text := public.adjust_cat_label(p_cat);
begin
  select * into i from public.invoices where id = p_invoice for update;
  if not found then raise exception 'Không tìm thấy hoá đơn'; end if;
  if not (public.is_payer() or public.can_manage_building(i.building_id) or public.can_edit_building(i.building_id)) then
    raise exception 'Chỉ Sale phụ trách toà, Giám sát, Kế toán hoặc Quản lý điều chỉnh hoá đơn';
  end if;
  if i.status <> 'chua_thu' then raise exception 'Hoá đơn đã thu hoặc đã huỷ, không điều chỉnh được'; end if;
  if p_total is null or p_total < 0 then raise exception 'Số tiền phải thu không hợp lệ'; end if;
  if p_cat is not null and cl is null then raise exception 'Nhóm lý do điều chỉnh không hợp lệ'; end if;
  p_total := round(p_total);
  select coalesce(jsonb_agg(x), '[]'::jsonb) into base from jsonb_array_elements(coalesce(i.lines, '[]'::jsonb)) x
   where not (jsonb_typeof(x) = 'object' and x->>'k' = 'dieu_chinh');
  auto := public.invoice_lines_sum(base, 'amount');
  delta := p_total - auto;
  if delta <> 0 and char_length(rs) < 5 and cl is null then raise exception 'Ghi lý do điều chỉnh (ít nhất 5 ký tự)'; end if;
  select full_name into who from public.profiles where id = auth.uid();
  nl := base || case when delta = 0 then '[]'::jsonb else jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
          'k', 'dieu_chinh', 'cat', p_cat,
          'label', left('Điều chỉnh' || coalesce(' (' || cl || ')', '') || case when rs <> '' then ': ' || rs else '' end, 140),
          'amount', delta, 'pre', delta, 'vat', 0, 'rate', 0,
          'by', coalesce(who, ''), 'at', to_char(now() at time zone 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY HH24:MI')))) end;
  perform set_config('app.invoice_refresh', '1', true);
  update public.invoices set lines = nl, amount = p_total, vat_amount = public.invoice_lines_sum(nl, 'vat') where id = i.id;
  perform set_config('app.invoice_refresh', '', true);
  select r.code, b.code, c.tenant_id into rm, bc, tid from public.contracts c join public.rooms r on r.id = c.room_id join public.buildings b on b.id = c.building_id where c.id = i.contract_id;
  for u in select id from public.payer_ids() id where id <> auth.uid() loop
    perform public.notify(u, 'nhac_thu_tien', 'Hoá đơn được điều chỉnh · ' || bc || ' P.' || rm,
      coalesce(who, 'Nhân viên') || ': ' || to_char(i.amount, 'FM999G999G999G999') || ' → ' || to_char(p_total, 'FM999G999G999G999') || ' đ'
      || case when delta <> 0 then ' · ' || coalesce(cl || ': ', '') || rs else ' (về số app tính)' end,
      'building', i.building_id, 'inv-adj-' || i.id || '-' || extract(epoch from now())::bigint || '-' || u);
  end loop;
  -- Báo khách đứng tên hợp đồng: số tiền đã chốt, mở app để quét QR
  if p_notify and i.amount is distinct from p_total then
    for u in select cp.id from public.customer_profiles cp where cp.tenant_id = tid loop
      perform public.notify(u, 'khac', 'Hoá đơn tháng ' || to_char(i.period, 'MM/YYYY') || ' đã cập nhật',
        'Phòng ' || rm || ': ' || to_char(p_total, 'FM999G999G999G999') || ' đ. Mở mục Thanh toán để xem chi tiết và quét mã QR.',
        'bill', i.id, 'inv-cus-' || i.id || '-' || extract(epoch from now())::bigint);
    end loop;
  end if;
  return p_total;
end $$;
revoke execute on function public.invoice_adjust(uuid, numeric, text, text, boolean) from public, anon;
grant execute on function public.invoice_adjust(uuid, numeric, text, text, boolean) to authenticated;

-- (3) khách xem chi tiết hoá đơn, dòng điều chỉnh không lộ ghi chú nội bộ
do $$
declare d text; d2 text;
begin
  select pg_get_functiondef('public.customer_invoices(uuid)'::regprocedure) into d;
  d2 := replace(d, 'select i.id, i.period, i.amount, i.due_date, i.status::text, i.pay_code, i.lines, i.paid_via',
    'select i.id, i.period, i.amount, i.due_date, i.status::text, i.pay_code,
           (select coalesce(jsonb_agg(case when jsonb_typeof(x) = ''object'' and x->>''k'' = ''dieu_chinh''
                    then jsonb_build_object(''k'', ''dieu_chinh'', ''label'', ''Điều chỉnh'' || coalesce('' · '' || public.adjust_cat_label(x->>''cat''), ''''), ''amount'', x->''amount'')
                    else x - ''by'' - ''at'' end), ''[]''::jsonb) from jsonb_array_elements(coalesce(i.lines, ''[]''::jsonb)) x),
           i.paid_via');
  if d2 = d then raise exception 'Không sửa được customer_invoices'; end if;
  execute d2;
end $$;
