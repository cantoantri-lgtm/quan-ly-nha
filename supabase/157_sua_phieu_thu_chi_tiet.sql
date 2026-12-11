-- Sửa phiếu thu đã thu theo từng khoản (anh Trí chốt 11/12/2026):
--  * Kế toán (quyền Sửa "Quản lý phòng trọ"), Giám sát, Quản lý nhập lại các khoản thực thu: Tiền phòng, Tiền điện nước, Tiền dịch vụ khác, Thu khác,
--    mỗi khoản có thuế suất; app tính trước thuế, tiền thuế từ thành tiền. Tổng các khoản = số tiền phiếu thu.
--  * Thay toàn bộ dòng chi tiết (kể cả dòng điều chỉnh) bằng các khoản vừa nhập. Ghi lịch sử vào ghi chú phiếu, báo người thu ban đầu.
--  * Phiếu khớp chuyển khoản tự động: chỉ sửa cách chia khoản, không đổi số tiền, ngày, hình thức.
--  * Chốt tháng: hoá đơn có dòng điều chỉnh lý do "Số điện" cũng coi là đã có tiền điện.

create or replace function public.invoice_fix_paid_lines(p_invoice uuid, p_collected_at date, p_via text, p_lines jsonb, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare i public.invoices; rs text := btrim(coalesce(p_reason, '')); who text; rm text; bc text; log text;
  stamp text := to_char(now() at time zone 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY HH24:MI');
  nl jsonb := '[]'; x jsonb; k text; a numeric; r numeric; pre numeric; total numeric := 0; parts text[] := '{}'; lbl text;
  auto_ck boolean;
begin
  select * into i from public.invoices where id = p_invoice for update;
  if not found then raise exception 'Không tìm thấy hoá đơn'; end if;
  if not (public.perm_level('phong_tro') >= 2 or public.can_manage_building(i.building_id)) then
    raise exception 'Chỉ người có quyền Sửa "Quản lý phòng trọ", Giám sát hoặc Quản lý sửa phiếu thu đã ghi';
  end if;
  if i.status <> 'da_thu' then raise exception 'Hoá đơn chưa thu, dùng nút Ghi nhận đã thu'; end if;
  if char_length(rs) < 5 then raise exception 'Ghi lý do sửa (ít nhất 5 ký tự)'; end if;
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
      'fix', true, 'by', (select full_name from public.profiles where id = auth.uid()), 'at', stamp));
    total := total + a;
    parts := parts || (lbl || ' ' || to_char(a, 'FM999G999G999G999'));
  end loop;
  if total <= 0 then raise exception 'Tổng số tiền phải lớn hơn 0'; end if;

  auto_ck := i.paid_via = 'chuyen_khoan';
  if auto_ck and (total <> i.amount or p_collected_at is distinct from i.collected_at or p_via is distinct from i.paid_via) then
    raise exception 'Phiếu khớp chuyển khoản tự động: chỉ chia lại các khoản, tổng phải đúng % đ', to_char(i.amount, 'FM999G999G999G999');
  end if;
  if not auto_ck then
    if p_via not in ('ck_tay', 'tien_mat') then raise exception 'Hình thức thu không hợp lệ'; end if;
    if p_collected_at is null or p_collected_at > (now() at time zone 'Asia/Ho_Chi_Minh')::date then raise exception 'Ngày thu không hợp lệ'; end if;
    if p_collected_at < i.period - 60 then raise exception 'Ngày thu cách kỳ hoá đơn quá xa, kiểm tra lại'; end if;
  end if;

  select full_name into who from public.profiles where id = auth.uid();
  log := '[Sửa phiếu thu ' || stamp || ' · ' || coalesce(who, '') || '] '
    || concat_ws('; ',
         case when not auto_ck and p_collected_at <> i.collected_at then 'ngày thu ' || to_char(i.collected_at, 'DD/MM') || '→' || to_char(p_collected_at, 'DD/MM') end,
         case when not auto_ck and p_via <> coalesce(i.paid_via, '') then 'hình thức ' || public.paid_via_label(i.paid_via) || '→' || public.paid_via_label(p_via) end,
         case when total <> i.amount then 'số tiền ' || to_char(i.amount, 'FM999G999G999G999') || '→' || to_char(total, 'FM999G999G999G999') end,
         'chi tiết: ' || array_to_string(parts, ', '))
    || '. Lý do: ' || rs;

  if total = i.amount and (auto_ck or (p_collected_at = i.collected_at and p_via = i.paid_via)) then
    -- chỉ chia lại khoản: giữ nguyên trạng thái đã thu, người thu, mã giao dịch
    update public.invoices set lines = nl, note = left(concat_ws(E'\n', nullif(btrim(coalesce(i.note, '')), ''), log), 2000) where id = i.id;
  else
    perform set_config('app.invoice_refresh', '1', true);
    update public.invoices set status = 'chua_thu' where id = i.id;
    update public.invoices set lines = nl, amount = total where id = i.id;
    update public.invoices set status = 'da_thu', paid_via = p_via, collected_at = p_collected_at,
      note = left(concat_ws(E'\n', nullif(btrim(coalesce(i.note, '')), ''), log), 2000)
     where id = i.id;
    update public.invoices set collected_by = coalesce(i.collected_by, collected_by) where id = i.id;
    perform set_config('app.invoice_refresh', '', true);
  end if;

  if i.collected_by is not null and i.collected_by <> auth.uid() then
    select r2.code, b.code into rm, bc from public.contracts c join public.rooms r2 on r2.id = c.room_id join public.buildings b on b.id = c.building_id where c.id = i.contract_id;
    perform public.notify(i.collected_by, 'cap_nhat_viec', 'Phiếu thu được sửa · ' || bc || ' P.' || rm,
      left(log, 300), 'building', i.building_id, 'inv-fixl-' || i.id || '-' || extract(epoch from now())::bigint);
  end if;
end $$;
revoke execute on function public.invoice_fix_paid_lines(uuid, date, text, jsonb, text) from public, anon;
grant execute on function public.invoice_fix_paid_lines(uuid, date, text, jsonb, text) to authenticated;

do $$
declare d text := pg_get_functiondef('public.month_close(date,date)'::regprocedure);
  a text := 'coalesce(i.lines @> ''[{"k":"dien"}]'', false)';
begin
  if position(a in d) = 0 then raise exception 'Không tìm thấy đoạn cần sửa trong month_close'; end if;
  execute replace(d, a, 'coalesce(i.lines @> ''[{"k":"dien"}]'' or i.lines @> ''[{"k":"dieu_chinh","cat":"so_dien"}]'', false)');
end $$;
