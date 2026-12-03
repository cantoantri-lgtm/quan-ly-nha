-- 137b: sổ thu chi toà ghi rõ hình thức thu của hoá đơn (SQL 137)
do $$
declare d text; d2 text; f regprocedure;
begin
  select p.oid::regprocedure into f from pg_proc p where p.proname = 'building_ledger' and p.pronamespace = 'public'::regnamespace limit 1;
  select pg_get_functiondef(f) into d;
  d2 := replace(d, $q$case when i.paid_via = 'chuyen_khoan' then 'Hoá đơn · chuyển khoản' else 'Hoá đơn · thu tay' end source$q$,
    $q$case i.paid_via when 'chuyen_khoan' then 'Hoá đơn · chuyển khoản' when 'ck_tay' then 'Hoá đơn · chuyển khoản (xác nhận tay)' when 'tien_mat' then 'Hoá đơn · tiền mặt' else 'Hoá đơn · thu tay' end source$q$);
  if d2 = d then raise exception 'Không sửa được building_ledger'; end if;
  execute d2;
end $$;
