-- 123: Nhận phòng 4 bước, 1 phiếu thu 1 QR (đợt 1)
-- Thiết kế: docs/superpowers/specs/2026-11-29-nhan-phong-giu-cho-tra-phong-design.md
--  * Hợp đồng nháp 'cho_thanh_toan': lưu khách, file, xe, số điện như hợp đồng thật nhưng không ra hoá đơn,
--    không tính lấp đầy, không khoá phòng.
--  * Phiếu 'nhan_phong' (mã KH… để SePay tự khớp): dòng cọc + tiền phòng + dòng khác. Thu đủ (tự khớp hoặc sale
--    bấm Đã nhận) thì: tách khoản con 'tien_coc' + hoá đơn tháng đầu đã thu, hợp đồng → hiệu lực, phòng → Đang ở,
--    huỷ các hồ sơ nháp khác của phòng. Phiếu cha không vào sổ thu chi / dòng tiền để không đếm 2 lần.
--  * Phòng thuê tháng chỉ thành 'dang_o' khi có hợp đồng hiệu lực (trừ phòng nhân viên ghi HOME) hoặc Quản lý nhập tay.

alter table public.contracts add column if not exists prepaid_to date
  check (prepaid_to is null or extract(day from prepaid_to) = 1);
comment on column public.contracts.prepaid_to is 'Tháng cuối đã thu tiền phòng trước (ngày 1). Hoá đơn tự động bắt đầu từ tháng sau.';
alter table public.customer_bills add column if not exists parent_id uuid references public.customer_bills(id) on delete cascade;
comment on column public.customer_bills.parent_id is 'Khoản con tách từ phiếu nhận phòng (phiếu cha không tính vào sổ).';
create index if not exists customer_bills_parent_idx on public.customer_bills(parent_id) where parent_id is not null;
create index if not exists contracts_room_pending_idx on public.contracts(room_id) where status = 'cho_thanh_toan';

-- ---------- Số điện nhận phòng: nháp được thiếu, bắt buộc khi chuyển hiệu lực ----------
create or replace function public.tg_contracts_elec_start() returns trigger
language plpgsql security definer set search_path = public as $$
declare rm public.rooms; changed boolean;
begin
  if auth.uid() is null then return new; end if;
  select * into rm from public.rooms where id = new.room_id;
  if not found or rm.rent_mode <> 'thang' then return new; end if;
  changed := tg_op = 'INSERT' or new.elec_start is distinct from old.elec_start or new.elec_start_photo_path is distinct from old.elec_start_photo_path;
  if new.elec_start_photo_path is not null and changed then
    if new.elec_start_photo_path not like 'dong-ho/' || rm.building_id::text || '/%' then raise exception 'Ảnh đồng hồ không thuộc toà này'; end if;
    if coalesce(new.elec_start_photo_store, '') not in ('r2', 'supabase') then raise exception 'Kho ảnh không hợp lệ'; end if;
  end if;
  if new.status = 'cho_thanh_toan' then   -- hồ sơ nháp: sale sửa tự do, chưa bắt buộc
    if changed and new.elec_start is not null then new.elec_start_at := now(); new.elec_start_taken_at := coalesce(new.elec_start_taken_at, now()); end if;
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if not changed then
      if old.status = 'cho_thanh_toan' and new.status = 'hieu_luc' then
        if new.elec_start is null or new.elec_start_photo_path is null then raise exception 'Phòng %: cần số điện đầu kỳ và ảnh đồng hồ trước khi nhận phòng', rm.code; end if;
      end if;
      return new;
    end if;
    if old.status <> 'cho_thanh_toan' and not public.can_manage_building(rm.building_id) then raise exception 'Chỉ Giám sát hoặc Quản lý sửa số điện lúc nhận phòng'; end if;
    if new.elec_start_photo_path is not distinct from old.elec_start_photo_path then raise exception 'Sửa số điện nhận phòng cần chụp ảnh đồng hồ mới'; end if;
  end if;
  if new.elec_start is null then raise exception 'Phòng %: nhập số điện đầu kỳ lúc khách nhận phòng', rm.code; end if;
  if new.elec_start_photo_path is null then raise exception 'Phòng %: chụp ảnh đồng hồ điện lúc khách nhận phòng', rm.code; end if;
  if changed then new.elec_start_at := now(); new.elec_start_taken_at := coalesce(new.elec_start_taken_at, now()); end if;
  return new;
end $$;
drop trigger if exists contracts_elec_start on public.contracts;
create trigger contracts_elec_start before insert or update of elec_start, elec_start_photo_path, status on public.contracts
  for each row execute function public.tg_contracts_elec_start();

-- ---------- Người ở cùng thêm được vào hồ sơ nháp ----------
do $$ declare d text; begin
  d := pg_get_functiondef('public.tg_occupants_guard()'::regprocedure);
  if position('if c.status <> ''hieu_luc'' then' in d) = 0 then raise exception 'tg_occupants_guard: không thấy đoạn cần sửa'; end if;
  execute replace(d, 'if c.status <> ''hieu_luc'' then', 'if c.status not in (''hieu_luc'', ''cho_thanh_toan'') then');
end $$;

-- ---------- Chặn đi tắt: hợp đồng nháp chỉ hiệu lực qua phiếu đã thu; hợp đồng mới phòng tháng do sale lập phải là nháp ----------
create or replace function public.tg_contracts_lease_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare rm public.rooms;
begin
  if auth.uid() is null or coalesce(current_setting('app.lease_activate', true), '') = '1' then return new; end if;
  select * into rm from public.rooms where id = new.room_id;
  if tg_op = 'INSERT' and new.status = 'hieu_luc' and rm.rent_mode = 'thang' and not public.is_manager() then
    raise exception 'Phòng % cho thuê qua bảng "Cho thuê phòng": phòng chuyển Đang cho thuê khi đã thu đủ tiền cọc và tiền phòng', rm.code;
  end if;
  if tg_op = 'UPDATE' and old.status = 'cho_thanh_toan' and new.status = 'hieu_luc' then
    raise exception 'Hồ sơ chờ thanh toán tự chuyển hiệu lực khi phiếu nhận phòng đã thu đủ';
  end if;
  if tg_op = 'UPDATE' and old.status in ('da_huy', 'da_ket_thuc') and new.status = 'cho_thanh_toan' then
    raise exception 'Không mở lại hợp đồng đã kết thúc hoặc đã huỷ thành hồ sơ chờ thanh toán';
  end if;
  return new;
end $$;
drop trigger if exists contracts_lease_guard on public.contracts;
create trigger contracts_lease_guard before insert or update of status on public.contracts
  for each row execute function public.tg_contracts_lease_guard();

-- ---------- Phòng thuê tháng chỉ "Đang cho thuê" khi có hợp đồng hiệu lực ----------
create or replace function public.tg_rooms_status_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or public.is_manager() then return new; end if;
  if new.status = 'dang_o' and old.status is distinct from 'dang_o' and new.rent_mode = 'thang'
     and coalesce(new.note, '') !~* '^\s*home\M'
     and not exists (select 1 from public.contracts c where c.room_id = new.id and c.status = 'hieu_luc') then
    raise exception 'Phòng % chuyển Đang cho thuê khi đã thu đủ tiền qua bảng "Cho thuê phòng"', new.code;
  end if;
  return new;
end $$;
drop trigger if exists rooms_status_guard on public.rooms;
create trigger rooms_status_guard before update of status on public.rooms
  for each row execute function public.tg_rooms_status_guard();

-- ---------- Báo cáo: hợp đồng nháp không tính; phiếu cha không đếm tiền ----------
do $$
declare f text; d text; n text;
begin
  foreach f in array array['report_occupancy_rooms', 'report_occupancy', 'ai_occupancy', 'ai_kpis'] loop
    select pg_get_functiondef(p.oid) into d from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = f;
    n := regexp_replace(d, 'c\.status\s*<>\s*''da_huy''', 'c.status in (''hieu_luc'', ''da_ket_thuc'')', 'g');
    if n = d then raise exception '%: không thấy đoạn lọc hợp đồng', f; end if;
    execute n;
  end loop;
  foreach f in array array['report_cashflow', 'report_cashflow_detail'] loop
    select pg_get_functiondef(p.oid) into d from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = f;
    n := regexp_replace(d, 'customer_bills\s+c\s+where\s+c\.status\s*=\s*''da_thanh_toan''', 'customer_bills c where c.kind <> ''nhan_phong'' and c.status = ''da_thanh_toan''', 'g');
    if n = d then raise exception '%: không thấy đoạn khoản thu khách', f; end if;
    execute n;
  end loop;
  d := pg_get_functiondef('public.building_ledger'::regproc);
  n := regexp_replace(d, 'where\s+cb\.status\s*=\s*''da_thanh_toan''', 'where cb.kind <> ''nhan_phong'' and cb.status = ''da_thanh_toan''', 'g');
  n := regexp_replace(n, 'r\.id\s*=\s*cp\.room_id', 'r.id = coalesce(cb.room_id, cp.room_id)', 'g');
  if n = d then raise exception 'building_ledger: không thấy đoạn cần sửa'; end if;
  execute n;
  d := pg_get_functiondef('public.generate_monthly_invoices(date)'::regprocedure);
  n := regexp_replace(d, 'ct\.status\s*=\s*''hieu_luc''', 'ct.status = ''hieu_luc'' and (ct.prepaid_to is null or per > ct.prepaid_to)');
  if n = d then raise exception 'generate_monthly_invoices: không thấy đoạn cần sửa'; end if;
  execute n;
end $$;

-- Kích hoạt từ phiếu đã thu (người bấm có thể là Kế toán) không bị chặn bởi kiểm tra quyền sửa hợp đồng
do $$ declare d text; n text; begin
  d := pg_get_functiondef('public.tg_contracts_before()'::regprocedure);
  n := regexp_replace(d, 'if\s+tg_op\s*=\s*''UPDATE''\s+and\s+auth\.uid\(\)\s+is\s+not\s+null\s+and\s+not\s+public\.can_manage_building\(old\.building_id\)\s+then',
    'if tg_op = ''UPDATE'' and auth.uid() is not null and coalesce(current_setting(''app.lease_activate'', true), '''') <> ''1'' and not public.can_manage_building(old.building_id) then');
  if n = d then raise exception 'tg_contracts_before: không thấy đoạn cần sửa'; end if;
  execute n;
end $$;

-- ---------- Lập / sửa phiếu nhận phòng ----------
create or replace function public.lease_bill_save(p_contract uuid, p_lines jsonb, p_prepaid_to date) returns jsonb
language plpgsql security definer set search_path = public as $$
declare c public.contracts; rm public.rooms; b public.customer_bills; cust uuid; l jsonb; v_lines jsonb := '[]'::jsonb;
  amt numeric := 0; a numeric; k text; ncoc int := 0; pto date;
begin
  select * into c from public.contracts where id = p_contract for update;
  if not found then raise exception 'Không tìm thấy hồ sơ'; end if;
  if public.app_role() is null or not (public.can_manage_building(c.building_id) or public.can_edit_building(c.building_id)) then
    raise exception 'Chỉ sale phụ trách toà, Giám sát hoặc Quản lý lập phiếu nhận phòng';
  end if;
  if c.status <> 'cho_thanh_toan' then raise exception 'Hồ sơ không ở trạng thái chờ thanh toán'; end if;
  select * into rm from public.rooms where id = c.room_id;
  if exists (select 1 from public.contracts x where x.room_id = c.room_id and x.status = 'hieu_luc') then
    raise exception 'Phòng % đang có hợp đồng hiệu lực', rm.code;
  end if;
  if not exists (select 1 from public.files f where f.kind = 'hop_dong' and f.contract_id = c.id) then raise exception 'Hồ sơ chưa có ảnh hoặc file hợp đồng'; end if;
  if rm.rent_mode = 'thang' and (c.elec_start is null or c.elec_start_photo_path is null) then raise exception 'Hồ sơ chưa có số điện đầu kỳ và ảnh đồng hồ'; end if;
  if jsonb_typeof(p_lines) <> 'array' or jsonb_array_length(p_lines) = 0 then raise exception 'Phiếu thu chưa có dòng nào'; end if;
  if jsonb_array_length(p_lines) > 20 then raise exception 'Phiếu thu tối đa 20 dòng'; end if;
  for l in select * from jsonb_array_elements(p_lines) loop
    k := l->>'k';
    if k not in ('coc', 'phong', 'khac') then raise exception 'Loại dòng không hợp lệ'; end if;
    a := round((l->>'amount')::numeric);
    if a is null or a <= 0 then raise exception 'Số tiền mỗi dòng phải lớn hơn 0'; end if;
    if k = 'coc' then ncoc := ncoc + 1; end if;
    v_lines := v_lines || jsonb_build_object('k', k, 'amount', a,
      'label', left(coalesce(nullif(btrim(l->>'label'), ''), case k when 'coc' then 'Tiền cọc' when 'phong' then 'Tiền phòng' else 'Khoản khác' end), 120));
    amt := amt + a;
  end loop;
  if ncoc > 1 then raise exception 'Phiếu chỉ có một dòng tiền cọc'; end if;
  pto := date_trunc('month', coalesce(p_prepaid_to, c.start_date))::date;
  if pto < date_trunc('month', c.start_date)::date or pto > (date_trunc('month', c.start_date) + interval '11 month')::date then
    raise exception 'Tháng "Thu đến hết tháng" phải từ tháng khách vào đến 12 tháng sau';
  end if;
  if exists (select 1 from public.customer_bills x where x.contract_id = c.id and x.kind = 'nhan_phong' and x.status = 'da_thanh_toan') then
    raise exception 'Phiếu nhận phòng đã thu tiền, không sửa được';
  end if;
  update public.contracts set prepaid_to = pto where id = c.id and prepaid_to is distinct from pto;
  select * into b from public.customer_bills x where x.contract_id = c.id and x.kind = 'nhan_phong' and x.status in ('chua_thanh_toan', 'cho_xac_nhan') for update;
  if found then
    if b.status = 'cho_xac_nhan' and (b.amount <> amt or b.lines is distinct from v_lines) then
      raise exception 'Khách đã báo chuyển tiền, xác nhận hoặc trả về trước khi sửa phiếu';
    end if;
    update public.customer_bills set amount = amt, lines = v_lines where id = b.id returning * into b;
  else
    select id into cust from public.customer_profiles where tenant_id = c.tenant_id limit 1;
    insert into public.customer_bills (customer_id, contract_id, building_id, room_id, kind, amount, lines, note, created_by, due_date)
    values (cust, c.id, c.building_id, c.room_id, 'nhan_phong', amt, v_lines, 'Nhận phòng ' || rm.code, auth.uid(), c.start_date)
    returning * into b;
    if cust is not null then
      perform public.notify(cust, 'khac', 'Khoản cần thanh toán: nhận phòng ' || rm.code, to_char(amt, 'FM999G999G999G999') || ' đ', 'bill', b.id, 'bill-new-' || b.id);
    end if;
  end if;
  return jsonb_build_object('id', b.id, 'pay_code', b.pay_code, 'amount', b.amount, 'status', b.status, 'lines', b.lines);
end $$;
revoke execute on function public.lease_bill_save(uuid, jsonb, date) from public, anon;
grant execute on function public.lease_bill_save(uuid, jsonb, date) to authenticated;

-- ---------- Thu đủ phiếu nhận phòng → kích hoạt hợp đồng ----------
create or replace function public.tg_cbills_lease_paid() returns trigger
language plpgsql security definer set search_path = public as $$
declare c public.contracts; rm public.rooms; dep numeric; rest numeric; ilines jsonb; vat numeric; why text; o_rec record; u uuid;
begin
  if new.kind <> 'nhan_phong' or new.status <> 'da_thanh_toan' or old.status = 'da_thanh_toan' or new.contract_id is null then return null; end if;
  select * into c from public.contracts where id = new.contract_id for update;
  select * into rm from public.rooms where id = c.room_id;
  begin
    if c.status <> 'cho_thanh_toan' then
      why := 'hồ sơ đã ' || case c.status when 'da_huy' then 'bị huỷ' else 'xử lý trước đó' end;
    elsif exists (select 1 from public.contracts o where o.room_id = c.room_id and o.status = 'hieu_luc') then
      why := 'phòng đã cho thuê theo hợp đồng khác';
    elsif rm.rent_mode = 'thang' and (c.elec_start is null or c.elec_start_photo_path is null) then
      why := 'hồ sơ thiếu số điện đầu kỳ';
    end if;
    if why is null then
      perform set_config('app.lease_activate', '1', true);
      select coalesce(sum((l->>'amount')::numeric) filter (where l->>'k' = 'coc'), 0),
             coalesce(sum((l->>'amount')::numeric) filter (where l->>'k' <> 'coc'), 0),
             coalesce(jsonb_agg(public.invoice_line(case l->>'k' when 'phong' then 'phong' else 'khac' end, l->>'label', null, (l->>'amount')::numeric, 10)) filter (where l->>'k' <> 'coc'), '[]'::jsonb)
        into dep, rest, ilines from jsonb_array_elements(new.lines) l;
      if dep > 0 then
        insert into public.customer_bills (customer_id, contract_id, building_id, room_id, kind, amount, status, confirmed_at, confirmed_by, txn_ref, note, parent_id, created_by)
        values (new.customer_id, c.id, c.building_id, c.room_id, 'tien_coc', dep, 'da_thanh_toan', coalesce(new.confirmed_at, now()), new.confirmed_by, new.txn_ref,
                'Tiền cọc · phiếu nhận phòng ' || new.pay_code, new.id, new.created_by);
      end if;
      if rest > 0 then
        select sum((v->>'vat')::numeric) into vat from jsonb_array_elements(ilines) v;
        insert into public.invoices (contract_id, building_id, period, amount, due_date, lines, vat_amount, status, paid_via, paid_amount, txn_ref, txn_at,
                                     collected_at, collected_by, note)
        values (c.id, c.building_id, date_trunc('month', c.start_date)::date, rest, c.start_date, ilines, vat, 'da_thu',
                case when new.txn_ref is not null then 'chuyen_khoan' else 'thu_cong' end, rest, new.txn_ref, coalesce(new.confirmed_at, now()),
                (coalesce(new.confirmed_at, now()) at time zone 'Asia/Ho_Chi_Minh')::date, new.confirmed_by,
                'Thu theo phiếu nhận phòng ' || new.pay_code ||
                case when c.prepaid_to > date_trunc('month', c.start_date)::date then ', đã thu đến hết tháng ' || to_char(c.prepaid_to, 'MM/YYYY') else '' end)
        on conflict (contract_id, period) do nothing;
      end if;
      update public.contracts set status = 'hieu_luc', deposit_status = case when dep > 0 then 'da_thu' else deposit_status end where id = c.id;
      -- Huỷ hồ sơ nháp khác của phòng
      for o_rec in select o.id, o.created_by from public.contracts o where o.room_id = c.room_id and o.status = 'cho_thanh_toan' and o.id <> c.id loop
        update public.customer_bills set status = 'huy' where contract_id = o_rec.id and kind = 'nhan_phong' and status in ('chua_thanh_toan', 'cho_xac_nhan');
        update public.contracts set status = 'da_huy', note = concat_ws(' · ', nullif(note, ''), 'Tự huỷ: phòng đã cho thuê hồ sơ khác') where id = o_rec.id;
        if o_rec.created_by is not null then
          perform public.notify(o_rec.created_by, 'khac', 'Hồ sơ phòng ' || rm.code || ' đã tự huỷ', 'Phòng đã cho thuê theo hồ sơ khác vừa thu đủ tiền', 'building', c.building_id, 'lease-cancel-' || o_rec.id);
        end if;
      end loop;
      perform set_config('app.lease_activate', '', true);
      if new.created_by is not null then
        perform public.notify(new.created_by, 'nhac_thu_tien', 'Phòng ' || rm.code || ' đã chuyển Đang cho thuê', 'Đã thu đủ ' || to_char(new.amount, 'FM999G999G999G999') || ' đ · ' || new.pay_code, 'building', c.building_id, 'lease-ok-' || new.id);
      end if;
      return null;
    end if;
  exception when others then
    why := 'lỗi khi kích hoạt: ' || left(sqlerrm, 200);
  end;
  -- Không kích hoạt được: giữ tiền đã nhận, báo người lập và Quản lý xử lý (không làm hỏng webhook ngân hàng)
  update public.customer_bills set note = concat_ws(' · ', nullif(note, ''), 'Đã nhận tiền nhưng chưa nhận phòng: ' || why) where id = new.id;
  for u in select distinct s.uid from (select new.created_by as uid union select id from public.profiles where role = 'quan_ly' and is_active) s where s.uid is not null loop
    perform public.notify(u, 'nhac_thu_tien', 'Phòng ' || rm.code || ': đã nhận tiền nhưng chưa nhận phòng', why || ' · ' || new.pay_code, 'building', c.building_id, 'lease-fail-' || new.id || '-' || u);
  end loop;
  return null;
end $$;
drop trigger if exists cbills_lease_paid on public.customer_bills;
create trigger cbills_lease_paid after update of status on public.customer_bills
  for each row execute function public.tg_cbills_lease_paid();
