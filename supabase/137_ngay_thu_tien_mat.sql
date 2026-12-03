-- 137: ngày thu tiền riêng theo hợp đồng và thu tiền mặt.
-- - billing_day mặc định 3. Chỉ lead trở lên (is_lead_up: Quản lý, Giám sát, trưởng nhóm / cấp 2 trở lên) được đặt khác 3 hoặc đổi.
--   Đổi ngày thu thì hạn các hoá đơn chưa thu từ tháng hiện tại trở đi đổi theo; quá hạn tính sau ngày đó (báo cáo dùng due_date).
-- - Mỗi lần ghi nhận thu tay chọn: Chuyển khoản (ck_tay) hoặc Tiền mặt (tien_mat). Tiền mặt chỉ lead trở lên.
--   chuyen_khoan = SePay tự xác nhận; thu_cong = dữ liệu cũ, không rõ hình thức.

-- 1) Hình thức thu trên hoá đơn tháng
alter table public.invoices drop constraint if exists invoices_paid_via_check;
alter table public.invoices add constraint invoices_paid_via_check check (paid_via in ('thu_cong', 'chuyen_khoan', 'ck_tay', 'tien_mat'));

create or replace function public.tg_invoices_paycode() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'UPDATE' then
    new.pay_code := old.pay_code;
    if auth.uid() is not null then
      if new.status = 'da_thu' and old.status = 'da_thu' then
        new.paid_via := old.paid_via; new.paid_amount := old.paid_amount;
        new.txn_ref := old.txn_ref; new.txn_at := old.txn_at;
      elsif new.status = 'da_thu' then
        new.paid_via := case when new.paid_via = 'tien_mat' then 'tien_mat' else 'ck_tay' end;
        if new.paid_via = 'tien_mat' and not public.is_lead_up() then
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

-- 2) Hình thức thu trên phiếu thu khách (phiếu nhận phòng, cọc, quyết toán)
alter table public.customer_bills add column if not exists paid_via text check (paid_via in ('chuyen_khoan', 'ck_tay', 'tien_mat'));

do $$
declare d text; d2 text;
begin
  select pg_get_functiondef('public.cbill_set(uuid, text)'::regprocedure) into d;
  d2 := replace(d, $q$  if p_action = 'xac_nhan' then
    if b.status not in ('chua_thanh_toan','cho_xac_nhan') then raise exception 'Khoản này đã xử lý'; end if;
    update public.customer_bills set status = 'da_thanh_toan', confirmed_at = now(), confirmed_by = auth.uid() where id = p_bill;$q$,
  $q$  if p_action in ('xac_nhan', 'tien_mat') then
    if b.status not in ('chua_thanh_toan','cho_xac_nhan') then raise exception 'Khoản này đã xử lý'; end if;
    if p_action = 'tien_mat' and not public.is_lead_up() then
      raise exception 'Ghi nhận thu tiền mặt do lead sale trở lên thực hiện. Khách chuyển khoản thì bấm Đã nhận chuyển khoản.';
    end if;
    update public.customer_bills set status = 'da_thanh_toan', confirmed_at = now(), confirmed_by = auth.uid(),
      paid_via = case when p_action = 'tien_mat' then 'tien_mat' else 'ck_tay' end where id = p_bill;$q$);
  if d2 = d then raise exception 'Không sửa được cbill_set'; end if;
  execute d2;

  select pg_get_functiondef('public.tg_cbills_lease_paid()'::regprocedure) into d;
  d2 := replace(d, $q$case when new.txn_ref is not null then 'chuyen_khoan' else 'thu_cong' end, rest$q$,
                   $q$case when new.txn_ref is not null then 'chuyen_khoan' when new.paid_via = 'tien_mat' then 'tien_mat' else 'ck_tay' end, rest$q$);
  if d2 = d then raise exception 'Không sửa được tg_cbills_lease_paid'; end if;
  execute d2;
end $$;

-- 3) Ngày thu tiền: chỉ lead trở lên được đặt khác 3 hoặc đổi
create or replace function public.tg_contracts_billing_day() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or coalesce(current_setting('app.lease_activate', true), '') = '1' then return new; end if;
  if (tg_op = 'INSERT' and coalesce(new.billing_day, 3) <> 3) or (tg_op = 'UPDATE' and new.billing_day is distinct from old.billing_day) then
    if not public.is_lead_up() then
      raise exception 'Ngày thu tiền mặc định là ngày 3. Đổi ngày thu do lead sale trở lên điều chỉnh.';
    end if;
  end if;
  return new;
end $$;
drop trigger if exists contracts_billing_day on public.contracts;
create trigger contracts_billing_day before insert or update of billing_day on public.contracts
  for each row execute function public.tg_contracts_billing_day();

-- Đổi ngày thu: dời hạn các hoá đơn chưa thu từ tháng hiện tại trở đi
create or replace function public.tg_contracts_billing_day_after() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  perform set_config('app.invoice_refresh', '1', true);
  update public.invoices set due_date = period + (new.billing_day - 1)
   where contract_id = new.id and status = 'chua_thu'
     and period >= date_trunc('month', (now() at time zone 'Asia/Ho_Chi_Minh')::date)::date;
  perform set_config('app.invoice_refresh', '', true);
  return null;
end $$;
drop trigger if exists contracts_billing_day_after on public.contracts;
create trigger contracts_billing_day_after after update of billing_day on public.contracts
  for each row when (new.billing_day is distinct from old.billing_day) execute function public.tg_contracts_billing_day_after();

revoke execute on function public.tg_contracts_billing_day(), public.tg_contracts_billing_day_after() from public, anon, authenticated;
