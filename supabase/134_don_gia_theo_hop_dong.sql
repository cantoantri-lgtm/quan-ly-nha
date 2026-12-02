-- 134: đơn giá điện, nước, xe, dịch vụ ghi theo từng hợp đồng (thoả thuận với khách lúc ký).
-- Để trống (null) = dùng đơn giá chung của toà (building_policy.fees) như trước. Ghi 0 = không thu khoản đó.
alter table public.contracts add column if not exists elec_price numeric check (elec_price >= 0);
alter table public.contracts add column if not exists water_price numeric check (water_price >= 0);
alter table public.contracts add column if not exists vehicle_fee numeric check (vehicle_fee >= 0);
alter table public.contracts add column if not exists service_fee numeric check (service_fee >= 0);
comment on column public.contracts.elec_price is 'Đơn giá điện đ/kWh theo hợp đồng; null = theo toà';
comment on column public.contracts.water_price is 'Tiền nước đ/người/tháng theo hợp đồng; null = theo toà';
comment on column public.contracts.vehicle_fee is 'Phí gửi xe đ/xe/tháng theo hợp đồng; null = theo toà';
comment on column public.contracts.service_fee is 'Phí dịch vụ đ/phòng/tháng theo hợp đồng; null = theo toà';

do $$
declare d text; d2 text;
begin
  select pg_get_functiondef('public.invoice_lines(uuid, date)'::regprocedure) into d;
  d2 := d;
  d2 := replace(d2, 'ep := public.building_unit_price(c.building_id, ''dien'');', 'ep := coalesce(c.elec_price, public.building_unit_price(c.building_id, ''dien''));');
  d2 := replace(d2, 'wp := public.building_unit_price(c.building_id, ''nuoc_nguoi'');', 'wp := coalesce(c.water_price, public.building_unit_price(c.building_id, ''nuoc_nguoi''));');
  d2 := replace(d2, 'if wp is not null then', 'if wp is not null and wp > 0 then');
  d2 := replace(d2, 'sp := public.building_unit_price(c.building_id, ''dich_vu'');', 'sp := coalesce(c.service_fee, public.building_unit_price(c.building_id, ''dich_vu''));');
  d2 := replace(d2, 'xp := public.building_unit_price(c.building_id, ''xe'');', 'xp := coalesce(c.vehicle_fee, public.building_unit_price(c.building_id, ''xe''));');
  if (length(d2) - length(replace(d2, 'coalesce(c.', ''))) / length('coalesce(c.') <> 4 or position('wp > 0' in d2) = 0 then
    raise exception 'Không sửa được invoice_lines';
  end if;
  execute d2;
end $$;
