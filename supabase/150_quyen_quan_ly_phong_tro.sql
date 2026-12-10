-- 150: chức năng phân quyền "Quản lý phòng trọ" (phong_tro), anh Trí yêu cầu 10/12/2026.
-- Mục đích: Kế toán mở và sửa hoá đơn tiền phòng sale đã ghi thu sai (sai ngày, sai hình thức, sai số tiền).
--   Xem (1): xem hoá đơn, hợp đồng, phòng, khách của mọi toà.
--   Sửa (2): bỏ đánh dấu đã thu; sửa phiếu thu đã ghi (ngày thu, hình thức, số tiền) qua invoice_fix_paid;
--            điều chỉnh, sửa chi tiết, chốt hoá đơn chưa thu ở mọi toà.
-- Hoá đơn khớp chuyển khoản tự động (SePay) không sửa được bằng invoice_fix_paid.

insert into public.perm_features (code, name, note, max_level, sort) values
  ('phong_tro', 'Quản lý phòng trọ',
   'Xem: hoá đơn, hợp đồng, phòng, khách mọi toà. Sửa: mở lại và sửa phiếu thu sale ghi sai (ngày thu, hình thức, số tiền), điều chỉnh hoá đơn mọi toà.', 2, 13)
on conflict (code) do nothing;
insert into public.perm_matrix (group_code, feature, level) values
  ('ke_toan', 'phong_tro', 2), ('pho_giam_doc', 'phong_tro', 2)
on conflict do nothing;

-- Đọc dữ liệu phòng trọ mọi toà
drop policy if exists invoices_select_phong_tro on public.invoices;
create policy invoices_select_phong_tro on public.invoices for select to authenticated using (public.perm_level('phong_tro') >= 1);
drop policy if exists invoices_update_phong_tro on public.invoices;
create policy invoices_update_phong_tro on public.invoices for update to authenticated
  using (public.perm_level('phong_tro') >= 2) with check (public.perm_level('phong_tro') >= 2);
drop policy if exists contracts_select_phong_tro on public.contracts;
create policy contracts_select_phong_tro on public.contracts for select to authenticated using (public.perm_level('phong_tro') >= 1);
drop policy if exists rooms_select_phong_tro on public.rooms;
create policy rooms_select_phong_tro on public.rooms for select to authenticated using (public.perm_level('phong_tro') >= 1);
drop policy if exists tenants_select_phong_tro on public.tenants;
create policy tenants_select_phong_tro on public.tenants for select to authenticated using (public.perm_level('phong_tro') >= 1);
drop policy if exists buildings_select_phong_tro on public.buildings;
create policy buildings_select_phong_tro on public.buildings for select to authenticated using (public.perm_level('phong_tro') >= 1);

-- Guard hoá đơn: người có quyền Sửa được làm như Giám sát (bỏ đã thu, đổi số tiền)
create or replace function public.tg_invoices_before() returns trigger
language plpgsql set search_path = public as $$
declare c public.contracts;
begin
  if tg_op = 'UPDATE' and auth.uid() is not null and not public.can_manage_building(old.building_id)
     and public.perm_level('phong_tro') < 2
     and coalesce(current_setting('app.invoice_refresh', true), '') <> '1' then
    if new.amount is distinct from old.amount or new.due_date is distinct from old.due_date
       or new.contract_id is distinct from old.contract_id or new.period is distinct from old.period
       or old.status <> 'chua_thu' or new.status not in ('chua_thu','da_thu') then
      raise exception 'Nhân viên chỉ được đánh dấu hoá đơn đã thu. Cần sửa thì báo giám sát hoặc kế toán.';
    end if;
  end if;

  if tg_op = 'INSERT' or new.contract_id is distinct from old.contract_id or new.period is distinct from old.period then
    select * into c from public.contracts where id = new.contract_id;
    new.building_id := c.building_id;
    new.period := date_trunc('month', new.period)::date;
    if new.due_date is null then new.due_date := new.period + (c.billing_day - 1); end if;
  end if;

  if new.status = 'da_thu' and (tg_op = 'INSERT' or old.status <> 'da_thu') then
    new.collected_at := coalesce(new.collected_at, (now() at time zone 'Asia/Ho_Chi_Minh')::date);
    new.collected_by := coalesce(auth.uid(), new.collected_by);
  elsif new.status <> 'da_thu' then
    new.collected_at := null; new.collected_by := null;
  end if;
  return new;
end $$;

-- Tiền mặt: lead sale trở lên hoặc người có quyền Sửa phòng trọ (kế toán sửa phiếu thu)
create or replace function public.tg_invoices_paycode() returns trigger
language plpgsql set search_path = public as $$
begin
  if tg_op = 'UPDATE' then
    new.pay_code := old.pay_code;
    if auth.uid() is not null then
      if new.status = 'da_thu' and old.status = 'da_thu' then
        new.paid_via := old.paid_via; new.paid_amount := old.paid_amount;
        new.txn_ref := old.txn_ref; new.txn_at := old.txn_at;
      elsif new.status = 'da_thu' then
        new.paid_via := case when new.paid_via = 'tien_mat' then 'tien_mat' else 'ck_tay' end;
        if new.paid_via = 'tien_mat' and not (public.is_lead_up() or public.perm_level('phong_tro') >= 2) then
          raise exception 'Ghi nhận thu tiền mặt do lead sale trở lên thực hiện. Khách chuyển khoản thì chọn Chuyển khoản.';
        end if;
        new.paid_amount := new.amount;
        new.txn_ref := null; new.txn_at := null;
      else
        new.paid_via := null; new.paid_amount := null; new.txn_ref := null; new.txn_at := null;
      end if;
    end if;
  end if;
  return new;
end $$;

create or replace function public.paid_via_label(p text) returns text language sql immutable set search_path = public as $$
  select case p when 'tien_mat' then 'tiền mặt' when 'ck_tay' then 'CK xác nhận tay' when 'chuyen_khoan' then 'CK tự động' when 'thu_cong' then 'thu tay' else coalesce(p, '?') end
$$;

-- Sửa phiếu thu đã ghi: ngày thu, hình thức (CK xác nhận tay / tiền mặt), số tiền. Lý do bắt buộc, ghi vào ghi chú hoá đơn.
create or replace function public.invoice_fix_paid(p_invoice uuid, p_collected_at date, p_via text, p_amount numeric,
  p_reason text, p_cat text default null) returns void
language plpgsql security definer set search_path = public as $$
declare i public.invoices; rs text := btrim(coalesce(p_reason, '')); who text; rm text; bc text; log text;
  stamp text := to_char(now() at time zone 'Asia/Ho_Chi_Minh', 'DD/MM/YYYY HH24:MI');
begin
  select * into i from public.invoices where id = p_invoice for update;
  if not found then raise exception 'Không tìm thấy hoá đơn'; end if;
  if not (public.perm_level('phong_tro') >= 2 or public.can_manage_building(i.building_id)) then
    raise exception 'Chỉ người có quyền Sửa "Quản lý phòng trọ", Giám sát hoặc Quản lý sửa phiếu thu đã ghi';
  end if;
  if i.status <> 'da_thu' then raise exception 'Hoá đơn chưa thu, dùng nút Ghi nhận đã thu'; end if;
  if i.paid_via = 'chuyen_khoan' then raise exception 'Hoá đơn khớp chuyển khoản tự động, không sửa được ở đây'; end if;
  if p_via not in ('ck_tay', 'tien_mat') then raise exception 'Hình thức thu không hợp lệ'; end if;
  if p_collected_at is null or p_collected_at > (now() at time zone 'Asia/Ho_Chi_Minh')::date then raise exception 'Ngày thu không hợp lệ'; end if;
  if p_collected_at < i.period - 60 then raise exception 'Ngày thu cách kỳ hoá đơn quá xa, kiểm tra lại'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Số tiền thu không hợp lệ'; end if;
  if char_length(rs) < 5 then raise exception 'Ghi lý do sửa (ít nhất 5 ký tự)'; end if;
  p_amount := round(p_amount);
  if p_collected_at = i.collected_at and p_via = i.paid_via and p_amount = i.amount then raise exception 'Không có gì thay đổi'; end if;

  select full_name into who from public.profiles where id = auth.uid();
  log := '[Sửa phiếu thu ' || stamp || ' · ' || coalesce(who, '') || '] '
    || concat_ws('; ',
         case when p_collected_at <> i.collected_at then 'ngày thu ' || to_char(i.collected_at, 'DD/MM') || '→' || to_char(p_collected_at, 'DD/MM') end,
         case when p_via <> coalesce(i.paid_via, '') then 'hình thức ' || public.paid_via_label(i.paid_via) || '→' || public.paid_via_label(p_via) end,
         case when p_amount <> i.amount then 'số tiền ' || to_char(i.amount, 'FM999G999G999G999') || '→' || to_char(p_amount, 'FM999G999G999G999') end)
    || '. Lý do: ' || rs;

  -- mở lại, điều chỉnh số tiền nếu cần, ghi thu lại với ngày và hình thức đúng
  update public.invoices set status = 'chua_thu' where id = i.id;
  if p_amount <> i.amount then
    perform public.invoice_adjust(i.id, p_amount, rs, p_cat, false);
  end if;
  update public.invoices set status = 'da_thu', paid_via = p_via, collected_at = p_collected_at,
    note = left(concat_ws(E'\n', nullif(btrim(coalesce(i.note, '')), ''), log), 2000)
   where id = i.id;

  -- báo người đã ghi thu ban đầu
  if i.collected_by is not null and i.collected_by <> auth.uid() then
    select r.code, b.code into rm, bc from public.contracts c join public.rooms r on r.id = c.room_id join public.buildings b on b.id = c.building_id where c.id = i.contract_id;
    perform public.notify(i.collected_by, 'cap_nhat_viec', 'Phiếu thu được sửa · ' || bc || ' P.' || rm,
      left(log, 300), 'building', i.building_id, 'inv-fix-' || i.id || '-' || extract(epoch from now())::bigint);
  end if;
end $$;
revoke execute on function public.invoice_fix_paid(uuid, date, text, numeric, text, text) from public, anon;
grant execute on function public.invoice_fix_paid(uuid, date, text, numeric, text, text) to authenticated;

-- Điều chỉnh / sửa chi tiết / chốt hoá đơn chưa thu: thêm người có quyền Sửa phòng trọ
do $$
declare f text; d text; old_cond text := 'if not (public.is_payer() or public.can_manage_building(i.building_id) or public.can_edit_building(i.building_id)) then';
  new_cond text := 'if not (public.is_payer() or public.perm_level(''phong_tro'') >= 2 or public.can_manage_building(i.building_id) or public.can_edit_building(i.building_id)) then';
begin
  foreach f in array array['public.invoice_adjust(uuid,numeric,text,text,boolean)', 'public.invoice_edit_lines(uuid,jsonb,text,boolean)', 'public.invoice_finalize(uuid)'] loop
    d := pg_get_functiondef(f::regprocedure);
    if position(old_cond in d) = 0 then raise exception 'Không tìm thấy điều kiện quyền trong %', f; end if;
    execute replace(d, old_cond, new_cond);
  end loop;
end $$;
