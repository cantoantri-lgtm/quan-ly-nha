-- 184: Thu khác "Tiền điện" / "Tiền nước" gộp vào dòng Điện / Nước của sổ thu chi (26/12/2026, anh Trí)
--  Hoá đơn phòng ghi tiền điện vào khoản "Điện". Thu khác ghi theo tên danh mục ("Tiền điện"),
--  nên báo cáo Lợi nhuận tách 2 dòng. Từ nay sổ thu chi (building_ledger) đổi tên khoản thu khác khi trả về:
--    nhóm Thuê đêm → "Thuê đêm" (như SQL 181) · "Tiền điện", "Điện" → "Điện" · "Tiền nước", "Nước" → "Nước".
--  Dữ liệu gốc giữ nguyên tên khoản; cột nội dung vẫn là ghi chú của khoản thu.

create or replace function public.ledger_income_category(p_category text) returns text
language sql stable security definer set search_path = public as $$
  select case
    when public.income_group(p_category) = 'dem' then 'Thuê đêm'
    when lower(btrim(coalesce(p_category, ''))) in ('tiền điện', 'điện') then 'Điện'
    when lower(btrim(coalesce(p_category, ''))) in ('tiền nước', 'nước') then 'Nước'
    else p_category end
$$;
revoke execute on function public.ledger_income_category(text) from public, anon;
grant execute on function public.ledger_income_category(text) to authenticated;

do $$
declare d text; a text := $x$case when public.income_group(x.category) = 'dem' then 'Thuê đêm' else x.category end$x$;
begin
  d := pg_get_functiondef('public.building_ledger(uuid, date, date)'::regprocedure);
  if position(a in d) = 0 then raise exception 'building_ledger đã khác, cần xem lại'; end if;
  execute replace(d, a, 'public.ledger_income_category(x.category)');
end $$;
