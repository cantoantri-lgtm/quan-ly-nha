-- 132: điều kiện "≥ 3 ảnh + ghi chú hiện trạng" trong lease_bill_save chỉ áp dụng khi cờ handover_required = on,
-- để bản chính thức (bảng Cho thuê 4 bước, chưa có bước Hiện trạng) vẫn lập phiếu thu được.
-- Bật khi giao diện 5 bước lên bản chính thức: update public.app_flags set value = 'on' where key = 'handover_required';
insert into public.app_flags(key, value) values ('handover_required', 'off') on conflict (key) do nothing;
do $$
declare d text; d2 text;
begin
  select pg_get_functiondef('public.lease_bill_save(uuid, jsonb, date)'::regprocedure) into d;
  d2 := replace(d, 'if (select count(*) from public.files f where f.kind = ''hien_trang'' and f.contract_id = c.id) < 3 then',
    'if coalesce((select value from public.app_flags where key = ''handover_required''), ''off'') = ''on'' and (select count(*) from public.files f where f.kind = ''hien_trang'' and f.contract_id = c.id) < 3 then');
  d2 := replace(d2, 'if coalesce(btrim(c.handover_note), '''') = '''' then',
    'if coalesce((select value from public.app_flags where key = ''handover_required''), ''off'') = ''on'' and coalesce(btrim(c.handover_note), '''') = '''' then');
  if d2 = d or position('handover_required' in d2) = 0 then raise exception 'Không sửa được lease_bill_save'; end if;
  execute d2;
end $$;
