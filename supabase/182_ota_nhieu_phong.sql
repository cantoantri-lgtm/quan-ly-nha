-- 182: Đặt phòng OTA nhiều phòng. Mỗi phòng của đơn là một đơn lưu trú riêng (xếp phòng, nhận phòng, thu tiền, trả phòng riêng).
-- Trước đây một đặt phòng chỉ có một đơn lưu trú, và bộ đọc email ezCloud chỉ đọc phòng đầu (dừng ở "Ghi chú:" của phòng 1).
-- stays.room_no: thứ tự phòng trong đặt phòng (1, 2, …). Tiền và hoa hồng chia theo giá từng phòng trong email; thiếu giá thì chia đều.

alter table public.stays add column if not exists room_no smallint not null default 1 check (room_no between 1 and 50);
alter table public.stays drop constraint if exists stays_ota_booking_id_key;
drop index if exists public.stays_ota_booking_id_key;
create unique index if not exists stays_ota_booking_room on public.stays (ota_booking_id, room_no);

-- Số phòng của một đặt phòng
create or replace function public.ota_room_count(b public.ota_bookings) returns int
language sql immutable set search_path = public as $$
  select greatest(coalesce(b.rooms, 1), jsonb_array_length(coalesce(b.room_lines, '[]'::jsonb)), 1)
$$;

-- Từng phòng của đặt phòng: loại phòng, tiền, hoa hồng, số khách
create or replace function public.ota_booking_slots(b public.ota_bookings)
returns table (room_no int, room_type text, amount numeric, commission numeric, guests int)
language plpgsql stable set search_path = public as $$
declare n int := public.ota_room_count(b); nl int := jsonb_array_length(coalesce(b.room_lines, '[]'::jsonb));
  tot numeric := coalesce(b.total, 0); com numeric := coalesce(b.commission, 0);
  sums numeric[] := '{}'; s_all numeric := 0; v numeric; l jsonb; i int;
  acc_a numeric := 0; acc_c numeric := 0; g_all int := greatest(coalesce(b.guests, 1), 1); g int; pax int;
begin
  for i in 1..nl loop
    select coalesce(sum((x->>'amount')::numeric), 0) into v from jsonb_array_elements(coalesce(b.room_lines -> (i - 1) -> 'nights', '[]'::jsonb)) x;
    sums := sums || v; s_all := s_all + v;
  end loop;
  for i in 1..n loop
    l := case when i <= nl then b.room_lines -> (i - 1) when nl = 1 then b.room_lines -> 0 end;
    room_no := i;
    room_type := nullif(btrim(coalesce(l ->> 'room_type', '')), '');
    if i < n then
      v := case when nl = n and s_all > 0 then sums[i] / s_all else 1.0 / n end;
      amount := round(tot * v); commission := round(com * v);
      acc_a := acc_a + amount; acc_c := acc_c + commission;
    else
      amount := tot - acc_a; commission := com - acc_c;
    end if;
    pax := case when i <= nl and (l ->> 'adults') is not null then coalesce((l ->> 'adults')::int, 0) + coalesce((l ->> 'children')::int, 0) end;
    g := g_all / n + case when i = 1 then g_all % n else 0 end;
    guests := greatest(coalesce(nullif(pax, 0), g), 1);
    return next;
  end loop;
end $$;

-- Đặt phòng → các đơn lưu trú (mỗi phòng một đơn)
create or replace function public.tg_ota_bookings_stay() returns trigger
language plpgsql security definer set search_path = public as $$
declare s public.stays; sl record; src text; tid uuid; o text := lower(coalesce(new.ota, '')); n int := public.ota_room_count(new);
  tag text;
begin
  if new.building_id is null then return new; end if;
  src := case when o like '%booking%' then 'booking' when o like '%agoda%' then 'agoda' when o like '%trip%' then 'trip' else 'khac' end;
  for sl in select * from public.ota_booking_slots(new) loop
    tag := case when n > 1 then ' · phòng ' || sl.room_no || '/' || n else '' end;
    tid := null;
    select t.id into tid from public.room_types t
     where t.building_id = new.building_id and exists (select 1 from unnest(t.ota_names) x where lower(x) = lower(coalesce(sl.room_type, ''))) limit 1;
    s := null;
    select * into s from public.stays where ota_booking_id = new.id and room_no = sl.room_no;
    if s.id is null then
      if new.status = 'huy' or new.checkin is null or new.checkout is null or new.checkout <= new.checkin then continue; end if;
      insert into public.stays (building_id, room_type_id, ota_room_type, source, ota_booking_id, room_no, ota_code, guest_name, guests, checkin, checkout,
        amount, commission, pay_mode, status, created_by, history)
      values (new.building_id, tid, sl.room_type, src, new.id, sl.room_no, new.code, coalesce(nullif(btrim(new.guest_name), ''), 'Khách OTA'), sl.guests,
        new.checkin, new.checkout, sl.amount, sl.commission,
        coalesce(new.pay_hint, case when src in ('agoda', 'trip') then 'nen_tang' else 'tai_quay' end), 'cho_xep', null,
        public.stay_log('[]', 'Đơn mới từ ' || coalesce(new.ota, 'OTA') || ' (' || new.code || ')' || tag));
      continue;
    end if;
    if new.status = 'huy' then
      if s.status in ('cho_xep', 'da_xep') then
        update public.stays set status = 'huy', updated_at = now(), history = public.stay_log(s.history, 'OTA báo huỷ đơn') where id = s.id;
      elsif s.status in ('dang_o', 'da_tra') and old.status is distinct from 'huy' then
        update public.stays set history = public.stay_log(s.history, 'OTA báo huỷ nhưng khách đã nhận phòng: kiểm tra') where id = s.id;
      end if;
      continue;
    end if;
    if s.status in ('cho_xep', 'da_xep') and (new.checkin, new.checkout) is distinct from (s.checkin, s.checkout)
       and new.checkin is not null and new.checkout > new.checkin then
      update public.stays set checkin = new.checkin, checkout = new.checkout,
        amount = case when s.paid_status = 'da_thu' then s.amount else sl.amount end,
        commission = sl.commission, guests = sl.guests, updated_at = now(),
        history = public.stay_log(s.history, 'OTA đổi ngày ' || to_char(s.checkin, 'DD/MM') || '-' || to_char(s.checkout, 'DD/MM')
          || ' → ' || to_char(new.checkin, 'DD/MM') || '-' || to_char(new.checkout, 'DD/MM'))
      where id = s.id;
      select * into s from public.stays where id = s.id;
    end if;
    -- tiền / hoa hồng đổi mà ngày giữ nguyên (email bổ sung hoa hồng, hoặc đơn nhiều phòng chia lại tiền): cập nhật đơn chưa thu
    if s.status in ('cho_xep', 'da_xep', 'dang_o') and s.paid_status <> 'da_thu'
       and (sl.amount, sl.commission) is distinct from (s.amount, s.commission) then
      update public.stays set amount = sl.amount, commission = sl.commission, updated_at = now(),
        history = public.stay_log(history, 'OTA cập nhật tiền: ' || to_char(sl.amount, 'FM999G999G999') || ' đ, hoa hồng '
          || to_char(sl.commission, 'FM999G999G999') || ' đ' || tag)
      where id = s.id;
    end if;
    if s.status in ('cho_xep', 'da_xep') and sl.room_type is not null and s.ota_room_type is distinct from sl.room_type then
      update public.stays set ota_room_type = sl.room_type, room_type_id = coalesce(tid, room_type_id) where id = s.id;
    elsif s.room_type_id is null and tid is not null then
      update public.stays set room_type_id = tid where id = s.id;
    end if;
    if n > 1 and s.status in ('cho_xep', 'da_xep') and s.guests is distinct from sl.guests then
      update public.stays set guests = sl.guests where id = s.id;
    end if;
    if tg_op = 'UPDATE' and new.pay_hint is not null and new.pay_hint is distinct from old.pay_hint
       and s.status in ('cho_xep', 'da_xep') and s.paid_status = 'chua_thu' and s.pay_mode is distinct from new.pay_hint then
      update public.stays set pay_mode = new.pay_hint, updated_at = now(),
        history = public.stay_log(history, 'Email OTA: ' || case when new.pay_hint = 'nen_tang' then 'khách đã trả trên nền tảng' else 'khách trả lúc nhận phòng' end)
      where id = s.id;
    end if;
  end loop;
  -- OTA bớt phòng: huỷ các phòng thừa chưa nhận
  if new.status <> 'huy' then
    update public.stays set status = 'huy', updated_at = now(), history = public.stay_log(history, 'OTA bớt phòng (còn ' || n || ' phòng)')
    where ota_booking_id = new.id and room_no > n and status in ('cho_xep', 'da_xep');
  end if;
  return new;
end $$;

-- Xếp phòng: phòng 1 của đặt phòng ghi lại vào ota_bookings.room_id như cũ
do $$
declare f text;
begin
  f := pg_get_functiondef('public.stay_assign_room(uuid, uuid)'::regprocedure);
  if position('if s.ota_booking_id is not null then update public.ota_bookings set room_id = p_room where id = s.ota_booking_id; end if;' in f) = 0 then
    raise exception 'stay_assign_room khác mẫu';
  end if;
  execute replace(f, 'if s.ota_booking_id is not null then update public.ota_bookings set room_id = p_room where id = s.ota_booking_id; end if;',
    'if s.ota_booking_id is not null and s.room_no = 1 then update public.ota_bookings set room_id = p_room where id = s.ota_booking_id; end if;');

  -- Huỷ một phòng của đơn nhiều phòng: đặt phòng chỉ huỷ khi không còn phòng nào
  f := pg_get_functiondef('public.stay_cancel(uuid, text)'::regprocedure);
  if position('  if s.ota_booking_id is not null then
    update public.ota_bookings set status = ''huy''' in f) = 0 then raise exception 'stay_cancel khác mẫu'; end if;
  execute replace(f, '  if s.ota_booking_id is not null then
    update public.ota_bookings set status = ''huy''',
    '  if s.ota_booking_id is not null and not exists (select 1 from public.stays x where x.ota_booking_id = s.ota_booking_id and x.id <> s.id and x.status <> ''huy'') then
    update public.ota_bookings set status = ''huy''');
end $$;

-- Huỷ đặt phòng trên app: huỷ mọi phòng chưa nhận
create or replace function public.ota_booking_cancel(p_booking uuid, p_reason text) returns void
language plpgsql security definer set search_path = public as $$
declare o public.ota_bookings; sid uuid; rs text := btrim(coalesce(p_reason, '')); who text;
begin
  select * into o from public.ota_bookings where id = p_booking for update;
  if not found then raise exception 'Không tìm thấy đặt phòng'; end if;
  if not (public.perm_level('dat_phong_ota') >= 2 or (o.building_id is not null and public.luu_tru_can_op(o.building_id))) then
    raise exception 'Bạn không có quyền huỷ đặt phòng này';
  end if;
  if o.status = 'huy' then raise exception 'Đặt phòng đã huỷ'; end if;
  if exists (select 1 from public.stays where ota_booking_id = o.id and status in ('dang_o', 'da_tra')) then
    raise exception 'Đã có phòng khách nhận: không huỷ cả đặt phòng được, huỷ từng phòng chưa nhận ở mục Khách lưu trú';
  end if;
  if char_length(rs) < 5 then raise exception 'Ghi lý do huỷ (ít nhất 5 ký tự)'; end if;
  if exists (select 1 from public.stays where ota_booking_id = o.id and status <> 'huy') then
    if not public.luu_tru_can_op(o.building_id) and not public.is_manager() then
      raise exception 'Đơn đã vào lịch phòng của toà: sale phụ trách toà hoặc Quản lý huỷ ở mục Khách lưu trú';
    end if;
    for sid in select id from public.stays where ota_booking_id = o.id and status in ('cho_xep', 'da_xep') order by room_no loop
      perform public.stay_cancel(sid, rs);
    end loop;
    return;
  end if;
  select full_name into who from public.profiles where id = auth.uid();
  update public.ota_bookings set status = 'huy', cancelled_at = coalesce(cancelled_at, now()),
    staff_cancelled_at = now(), staff_cancelled_by = auth.uid(), staff_cancel_reason = left(rs, 300),
    status_text = 'Huỷ trên app' || coalesce(' · ' || who, '')
  where id = o.id;
end $$;

-- Khôi phục đặt phòng: khôi phục mọi phòng đã huỷ
create or replace function public.ota_booking_restore(p_booking uuid) returns void
language plpgsql security definer set search_path = public as $$
declare o public.ota_bookings; who text; d date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
begin
  select * into o from public.ota_bookings where id = p_booking for update;
  if not found then raise exception 'Không tìm thấy đặt phòng'; end if;
  if not (public.perm_level('dat_phong_ota') >= 2 or (o.building_id is not null and public.luu_tru_can_op(o.building_id))) then
    raise exception 'Bạn không có quyền khôi phục đặt phòng này';
  end if;
  if o.status <> 'huy' then raise exception 'Đặt phòng chưa huỷ'; end if;
  if o.checkout is not null and o.checkout <= d then raise exception 'Đặt phòng đã qua ngày trả phòng'; end if;
  select full_name into who from public.profiles where id = auth.uid();
  update public.ota_bookings set status = 'moi', cancelled_at = null,
    staff_cancelled_at = null, staff_cancelled_by = null, staff_cancel_reason = null,
    status_text = 'Khôi phục trên app' || coalesce(' · ' || who, '')
  where id = o.id;
  update public.stays set status = case when room_id is null then 'cho_xep' else 'da_xep' end, updated_at = now(),
    history = public.stay_log(history, 'Khôi phục đặt phòng')
  where ota_booking_id = o.id and status = 'huy' and room_no <= public.ota_room_count(o);
end $$;
