-- 129: QR chuyển khoản theo tài khoản của từng toà (building_bank_accounts), bỏ tài khoản chung.
-- Toà chưa cài tài khoản thì không ra QR (giao diện báo cần cài).

-- Tài khoản nhận tiền của một toà: nhân sự đăng nhập, hoặc khách thuê thuộc toà đó
create or replace function public.pay_account(p_building uuid)
returns table(bank_bin text, bank_name text, account_no text, account_name text)
language sql stable security definer set search_path = public as $$
  select a.bank_bin, a.bank_name, a.account_no, a.account_name
    from public.building_bank_accounts a
   where a.building_id = p_building
     and (public.app_role() is not null
          or (public.is_customer() and exists (select 1 from public.customer_profiles cp where cp.id = auth.uid() and cp.building_id = p_building)))
$$;
revoke execute on function public.pay_account(uuid) from public, anon;
grant execute on function public.pay_account(uuid) to authenticated;

-- Trang thanh toán theo mã hoá đơn (link gửi khách): tài khoản của toà có hoá đơn
create or replace function public.invoice_pay_info(p_code text) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'pay_code', i.pay_code, 'amount', i.amount, 'status', i.status, 'period', i.period, 'due_date', i.due_date,
    'room', r.code, 'building', b.name, 'transfer_note', i.transfer_note,
    'bank_bin', s.bank_bin, 'bank_name', s.bank_name, 'account_no', s.account_no, 'account_name', s.account_name)
  from public.invoices i
  join public.contracts c on c.id = i.contract_id
  join public.rooms r on r.id = c.room_id
  join public.buildings b on b.id = c.building_id
  left join public.building_bank_accounts s on s.building_id = c.building_id
  where i.pay_code = upper(trim(p_code)) and i.status <> 'huy'
$$;
