-- 148: báo cáo AI tách tiền thu theo hình thức: chuyển khoản / tiền mặt / chưa rõ (anh Trí 05/12/2026).
-- Trước đây AI coi khoản "thu tay" là tiền mặt. Phân loại:
--   hoá đơn tháng: chuyen_khoan (SePay tự ghi), ck_tay (sale ghi nhận khách đã chuyển) = chuyển khoản; tien_mat = tiền mặt;
--                  thu_cong hoặc trống = ghi nhận tay trước khi có ô hình thức thu (SQL 137), chưa rõ.
--   phiếu thu khách: có mã giao dịch hoặc paid_via chuyển khoản = chuyển khoản; tien_mat = tiền mặt; còn lại chưa rõ.
--   thu khác của toà: theo cột method.
-- Không gồm tiền cọc (như cash_revenue).

create or replace function public.pay_method_group(p_via text, p_has_txn boolean default false) returns text
language sql immutable set search_path = public as $$
  select case when p_via in ('chuyen_khoan', 'ck_tay') or p_has_txn then 'ck'
              when p_via = 'tien_mat' then 'tien_mat' else 'chua_ro' end
$$;

create or replace function public.cash_by_method(p_from date, p_to date, p_buildings uuid[] default null)
returns jsonb language sql stable security definer set search_path = public as $$
  with x as (
    select public.pay_method_group(i.paid_via, i.txn_ref is not null) g, i.amount a from public.invoices i
     where i.status = 'da_thu' and public.rev_day(i.collected_at) between p_from and p_to
       and (p_buildings is null or i.building_id = any(p_buildings))
    union all
    select public.pay_method_group(cb.paid_via::text, cb.txn_ref is not null), cb.amount from public.customer_bills cb
     where cb.status = 'da_thanh_toan' and cb.kind not in ('tien_coc', 'nhan_phong', 'tra_phong')
       and public.rev_day(cb.confirmed_at) between p_from and p_to
       and (p_buildings is null or cb.building_id = any(p_buildings))
    union all
    select public.pay_method_group(bi.method::text), bi.amount from public.building_incomes bi
     where public.rev_day(bi.received_on) between p_from and p_to
       and (p_buildings is null or bi.building_id = any(p_buildings)))
  select jsonb_build_object(
    'ck', coalesce(sum(a) filter (where g = 'ck'), 0),
    'tien_mat', coalesce(sum(a) filter (where g = 'tien_mat'), 0),
    'chua_ro', coalesce(sum(a) filter (where g = 'chua_ro'), 0))
  from x
$$;
revoke execute on function public.cash_by_method(date, date, uuid[]) from public, anon;
grant execute on function public.cash_by_method(date, date, uuid[]) to authenticated;

do $$
declare d text; d2 text;
begin
  select pg_get_functiondef('public.ai_revenue(date, date, text)'::regprocedure) into d;
  d2 := replace(d,
    'public.cash_revenue(g::date, (g + interval ''1 month'' - interval ''1 day'')::date, array[b.id])',
    'public.cash_revenue(g::date, (g + interval ''1 month'' - interval ''1 day'')::date, array[b.id]) || jsonb_build_object(''by_method'', public.cash_by_method(g::date, (g + interval ''1 month'' - interval ''1 day'')::date, array[b.id]))');
  d2 := replace(d2,
    'App có số thu từ 11/2026; tháng trước đó chưa có dữ liệu, không phải doanh thu bằng 0.',
    'App có số thu từ 11/2026; tháng trước đó chưa có dữ liệu, không phải doanh thu bằng 0. cash_monthly.by_method tách tiền thực thu theo hình thức: ck = chuyển khoản (SePay tự ghi và sale ghi nhận khách đã chuyển), tien_mat = tiền mặt, chua_ro = ghi nhận tay chưa ghi hình thức (KHÔNG được coi là tiền mặt). Câu hỏi về tiền mặt chỉ dùng tien_mat; câu hỏi chuyển khoản dùng ck; có chua_ro thì nêu riêng và nói rõ chưa phân loại.');
  if d2 = d or position('cash_by_method' in d2) = 0 or position('by_method tách' in d2) = 0 then
    raise exception 'ai_revenue đổi khác dự kiến';
  end if;
  execute d2;
end $$;
