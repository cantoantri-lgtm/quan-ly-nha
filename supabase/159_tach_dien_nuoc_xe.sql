-- Sửa phiếu thu / hoá đơn theo khoản: tách Tiền điện, Tiền nước, Tiền xe, Tiền dịch vụ khác (anh Trí chốt 11/12/2026).
-- Các khoản nhận: phong, dien, nuoc, xe, dich_vu, khac.
do $$
declare f text; d text; a text := 'k not in (''phong'', ''dien'', ''dich_vu'', ''khac'')';
begin
  foreach f in array array['public.invoice_fix_paid_lines(uuid,date,text,jsonb,text)', 'public.invoice_set_lines(uuid,jsonb,text)'] loop
    d := pg_get_functiondef(f::regprocedure);
    if position(a in d) = 0 then raise exception 'Không tìm thấy đoạn cần sửa trong %', f; end if;
    execute replace(d, a, 'k not in (''phong'', ''dien'', ''nuoc'', ''xe'', ''dich_vu'', ''khac'')');
  end loop;
end $$;
