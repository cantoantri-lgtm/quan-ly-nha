-- Khách lưu trú qua ngày bắt buộc có CCCD / hộ chiếu (anh Trí chốt 12/12/2026):
--  * Đơn khách trực tiếp: nhập loại giấy tờ, số giấy tờ (hộ chiếu kèm quốc tịch) và xác nhận khách đồng ý ngay khi tạo đơn.
--    Khách đã có trong toà (cùng số giấy tờ) thì dùng lại hồ sơ cũ. Khách được gắn vào đơn (stay_guests).
--  * Nhận phòng (mọi nguồn, kể cả OTA): từng khách phải đủ số giấy tờ, đồng ý lưu và ảnh giấy tờ (tenant_has_cccd).
--  * stay_guest_list: khách đã gắn với đơn, chỉ hiện 4 số cuối giấy tờ.

create or replace function public.stay_create_direct(p_building uuid, p_room uuid, p_checkin date, p_checkout date,
  p_guest_name text, p_phone text, p_guests int, p_note text default null) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  raise exception 'Khách lưu trú bắt buộc có CCCD / hộ chiếu. Tải lại app (Ctrl + F5) để có ô nhập giấy tờ.';
end $$;

create or replace function public.stay_create_direct(p_building uuid, p_room uuid, p_checkin date, p_checkout date,
  p_guest_name text, p_phone text, p_guests int, p_note text, p_id_type text, p_id_number text, p_nationality text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r public.rooms; price numeric; s public.stays; ov int; tid uuid;
  nm text := btrim(coalesce(p_guest_name, '')); ph text := nullif(btrim(coalesce(p_phone, '')), '');
  idt text := coalesce(p_id_type, ''); idn text; nat text := nullif(btrim(coalesce(p_nationality, '')), '');
begin
  if not public.luu_tru_can_op(p_building) then raise exception 'Bạn không có quyền tạo đơn lưu trú ở toà này'; end if;
  perform public.stay_room_ok(p_building, p_room);
  if p_checkin is null or p_checkout is null or p_checkout <= p_checkin then raise exception 'Ngày trả phòng phải sau ngày nhận phòng'; end if;
  if p_checkout - p_checkin > 60 then raise exception 'Đơn lưu trú tối đa 60 đêm'; end if;
  if char_length(nm) < 2 then raise exception 'Nhập tên khách'; end if;
  if idt not in ('cccd', 'passport') then raise exception 'Chọn loại giấy tờ: CCCD hoặc hộ chiếu'; end if;
  idn := case when idt = 'passport' then upper(regexp_replace(coalesce(p_id_number, ''), '[^A-Za-z0-9]', '', 'g'))
              else regexp_replace(coalesce(p_id_number, ''), '\D', '', 'g') end;
  if idt = 'cccd' and idn !~ '^(\d{9}|\d{12})$' then raise exception 'Số CCCD phải đủ 12 số (CMND cũ 9 số). Khách nước ngoài: chọn Hộ chiếu'; end if;
  if idt = 'passport' and idn !~ '^[A-Z0-9]{6,20}$' then raise exception 'Số hộ chiếu gồm 6–20 chữ và số'; end if;
  if idt = 'passport' and nat is null then raise exception 'Nhập quốc tịch của khách'; end if;
  select * into r from public.rooms where id = p_room;
  select nightly_price into price from public.room_types where id = r.room_type_id;
  if price is null or price <= 0 then
    raise exception 'Loại phòng % chưa có giá đêm. Leader sale nhập ở mục Bảng giá đêm.', coalesce(r.room_type, r.code);
  end if;

  -- hồ sơ khách: dùng lại nếu toà đã có khách cùng số giấy tờ
  select t.id into tid from public.tenants t
   where t.building_id = p_building and t.id_type = idt and t.id_number = idn order by t.created_at desc limit 1;
  if tid is null then
    insert into public.tenants (building_id, full_name, phone, id_type, id_number, nationality, cccd_consent_at, cccd_consent_by, cccd_consent_note, note)
    values (p_building, nm, ph, idt, idn, case when idt = 'passport' then left(nat, 60) end, now(), auth.uid(),
            'Khách lưu trú qua ngày, đồng ý khi đặt phòng', 'Khách lưu trú ' || to_char(p_checkin, 'DD/MM') || '-' || to_char(p_checkout, 'DD/MM'))
    returning id into tid;
  else
    update public.tenants set phone = coalesce(phone, ph), cccd_consent_at = coalesce(cccd_consent_at, now()),
      cccd_consent_by = coalesce(cccd_consent_by, auth.uid()) where id = tid;
  end if;

  ov := public.stay_overlaps(p_room, p_checkin, p_checkout);
  insert into public.stays (building_id, room_id, room_type_id, source, guest_name, guest_phone, guests, checkin, checkout, amount, pay_mode, status, note, history)
  values (p_building, p_room, r.room_type_id, 'truc_tiep', nm, ph, greatest(coalesce(p_guests, 1), 1),
    p_checkin, p_checkout, price * (p_checkout - p_checkin), 'truoc', 'da_xep', nullif(btrim(coalesce(p_note, '')), ''),
    public.stay_log('[]', 'Tạo đơn khách trực tiếp, phòng ' || r.code || ', ' || case when idt = 'passport' then 'hộ chiếu' else 'CCCD' end || ' ···' || right(idn, 4)))
  returning * into s;
  insert into public.stay_guests (stay_id, tenant_id) values (s.id, tid) on conflict do nothing;
  return jsonb_build_object('id', s.id, 'overlaps', ov);
end $$;
revoke execute on function public.stay_create_direct(uuid, uuid, date, date, text, text, int, text, text, text, text) from public, anon;
grant execute on function public.stay_create_direct(uuid, uuid, date, date, text, text, int, text, text, text, text) to authenticated;

create or replace function public.stay_guest_list(p_stay uuid)
returns table(tenant_id uuid, full_name text, id_type text, id_tail text, nationality text, has_photos boolean)
language plpgsql stable security definer set search_path = public as $$
declare b uuid;
begin
  select building_id into b from public.stays where id = p_stay;
  if b is null or not public.luu_tru_can_view(b) then raise exception 'Không xem được đơn này'; end if;
  return query
    select t.id, t.full_name, t.id_type, right(t.id_number, 4), t.nationality, public.tenant_has_cccd(t.id)
    from public.stay_guests g join public.tenants t on t.id = g.tenant_id
    where g.stay_id = p_stay order by t.created_at, t.id;
end $$;
revoke execute on function public.stay_guest_list(uuid) from public, anon;
grant execute on function public.stay_guest_list(uuid) to authenticated;

-- nhận phòng: từng khách phải đủ giấy tờ (số, đồng ý lưu, ảnh)
do $$
declare d text := pg_get_functiondef('public.stay_checkin(uuid,uuid[])'::regprocedure);
  a text := 'insert into public.stay_guests (stay_id, tenant_id) select s.id, x from unnest(p_tenants) x on conflict do nothing;';
begin
  if position(a in d) = 0 then raise exception 'Không tìm thấy đoạn cần sửa trong stay_checkin'; end if;
  execute replace(d, a,
    'if exists (select 1 from unnest(p_tenants) x where not public.tenant_has_cccd(x)) then
    raise exception ''Mỗi khách lưu trú cần số CCCD / hộ chiếu, xác nhận đồng ý và ảnh giấy tờ'';
  end if;
  ' || a);
end $$;
