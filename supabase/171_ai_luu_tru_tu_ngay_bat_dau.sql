-- 171: ai_stays (SQL 170) tính đêm có sẵn từ ngày toà bắt đầu kinh doanh theo đêm (đơn lưu trú sớm nhất),
-- để các tháng trước đó không hiện công suất 0% gây hiểu nhầm.

create or replace function public.ai_stays(p_building text default null, p_from date default null, p_to date default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  t date := public.ai_today();
  f date := coalesce(p_from, (date_trunc('month', public.ai_today()) - interval '5 month')::date);
  e date := coalesce(p_to, (date_trunc('month', public.ai_today()) + interval '2 month' - interval '1 day')::date);
  ids uuid[];
begin
  perform public.ai_guard();
  if e < f or e - f > 400 then raise exception 'Khoảng ngày không hợp lệ (tối đa 13 tháng)'; end if;
  select coalesce(array_agg(b.id), array[]::uuid[]) into ids
    from public.buildings b
   where b.id = any(public.ai_building_ids(p_building))
     and (exists (select 1 from public.rooms r where r.building_id = b.id and r.rent_mode = 'dem')
          or exists (select 1 from public.stays s where s.building_id = b.id));

  return (
  with st as (
    select s.*, b.code bcode, coalesce(rt.name, s.ota_room_type, 'Chưa rõ loại phòng') rtype
      from public.stays s join public.buildings b on b.id = s.building_id
      left join public.room_types rt on rt.id = s.room_type_id
     where s.building_id = any(ids)
  ), months as (
    select m::date ms, (m + interval '1 month' - interval '1 day')::date me
      from generate_series(date_trunc('month', f), date_trunc('month', e), interval '1 month') m
  ), night_rooms as (
    select building_id, count(*) n from public.rooms where building_id = any(ids) and rent_mode = 'dem' group by 1
  ), starts as (
    -- ngày bắt đầu kinh doanh theo đêm của toà: đơn lưu trú sớm nhất (kể cả đơn huỷ)
    select building_id, min(checkin) d from public.stays where building_id = any(ids) group by 1
  ), mrow as (
    -- mỗi đơn × tháng: số đêm rơi vào tháng, tiền chia theo đêm
    select st.building_id, st.bcode, st.source, st.rtype, mo.ms,
      greatest(0, least(st.checkout, mo.me + 1) - greatest(st.checkin, mo.ms)) n,
      st.amount, st.commission, greatest(st.nights, st.checkout - st.checkin, 1) tot
    from st join months mo on st.checkin <= mo.me and st.checkout > mo.ms
    where st.status <> 'huy'
  ), m_bld as (
    select mo.ms, b.id, b.code, coalesce(nr.n, 0) rooms,
      coalesce(nr.n, 0) * ((mo.me - greatest(mo.ms, coalesce(sd.d, mo.ms))) + 1) avail,
      coalesce(sum(x.n), 0) sold,
      round(coalesce(sum(x.amount * x.n / x.tot), 0)) rev,
      round(coalesce(sum(x.commission * x.n / x.tot), 0)) com
    from months mo cross join public.buildings b
    left join night_rooms nr on nr.building_id = b.id
    left join starts sd on sd.building_id = b.id
    left join mrow x on x.building_id = b.id and x.ms = mo.ms
    where b.id = any(ids) and (sd.d is null or mo.me >= sd.d)
    group by mo.ms, mo.me, b.id, b.code, nr.n, sd.d
  )
  select jsonb_build_object(
    'as_of', t, 'tu', f, 'den', e,
    'note', 'Lưu trú qua ngày (thuê theo đêm, khách OTA Booking.com / Trip.com / Expedia và khách trực tiếp). '
      || 'dem_ban = số đêm phòng đã bán; dem_co_san = số phòng theo đêm × số ngày; cong_suat_pct = dem_ban / dem_co_san; '
      || 'ADR = doanh_thu / dem_ban; RevPAR = doanh_thu / dem_co_san. doanh_thu tính theo đêm ở (tiền đơn chia đều mỗi đêm), '
      || 'hoa_hong là hoa hồng OTA, thuc_nhan = doanh_thu − hoa_hong. Tháng sau hôm nay là số đặt trước (on the books), chưa chắc chắn. '
      || 'Một toà có thể vừa có phòng thuê tháng vừa có phòng thuê theo đêm (VD 89CMT8): báo cáo lưu trú chỉ tính phòng theo đêm. '
      || 'Đơn huỷ không tính vào đêm bán và doanh thu. Tháng trước ngày bắt đầu kinh doanh theo đêm (bat_dau_kinh_doanh) không có dòng; tháng bắt đầu chỉ tính đêm có sẵn từ ngày đó.',
    'toa', (select coalesce(jsonb_agg(jsonb_build_object(
        'building_id', b.id, 'code', b.code, 'name', b.name,
        'phong_theo_dem', coalesce((select n from night_rooms where building_id = b.id), 0),
        'bat_dau_kinh_doanh', (select d from starts where building_id = b.id),
        'phong_theo_dem_ds', (select coalesce(jsonb_agg(r.code order by r.code), '[]'::jsonb) from public.rooms r where r.building_id = b.id and r.rent_mode = 'dem'),
        'hom_nay', jsonb_build_object(
          'dang_co_khach', (select count(*) from st where st.building_id = b.id and st.status = 'dang_o'),
          'chua_hoan_tat_nhan_phong', (select count(*) from st where st.building_id = b.id and st.status = 'dang_o' and st.checkin_done_at is null),
          'khach_den_hom_nay', (select count(*) from st where st.building_id = b.id and st.checkin = t and st.status in ('cho_xep', 'da_xep', 'dang_o')),
          'khach_di_hom_nay', (select count(*) from st where st.building_id = b.id and st.checkout = t and st.status in ('dang_o', 'da_tra')),
          'chua_xep_phong_7_ngay', (select count(*) from st where st.building_id = b.id and st.status = 'cho_xep' and st.checkin between t and t + 7),
          'den_tre_chua_nhan_phong', (select count(*) from st where st.building_id = b.id and st.status in ('cho_xep', 'da_xep') and st.checkin < t and st.checkout > t),
          'qua_ngay_tra_chua_tra_phong', (select count(*) from st where st.building_id = b.id and st.status = 'dang_o' and st.checkout < t)),
        'tien', jsonb_build_object(
          'khach_tra_tai_cho_chua_thu', (select coalesce(sum(st.amount), 0) from st where st.building_id = b.id and st.status in ('dang_o', 'da_tra') and st.pay_mode in ('tai_quay', 'truoc') and st.paid_status <> 'da_thu'),
          'khach_tra_tai_cho_chua_thu_so_don', (select count(*) from st where st.building_id = b.id and st.status in ('dang_o', 'da_tra') and st.pay_mode in ('tai_quay', 'truoc') and st.paid_status <> 'da_thu'),
          'ota_chua_chuyen_tien_ve', (select coalesce(sum(st.amount - st.commission), 0) from st where st.building_id = b.id and st.status in ('dang_o', 'da_tra') and st.pay_mode = 'nen_tang' and st.paid_status <> 'da_thu'),
          'ota_chua_chuyen_tien_ve_so_don', (select count(*) from st where st.building_id = b.id and st.status in ('dang_o', 'da_tra') and st.pay_mode = 'nen_tang' and st.paid_status <> 'da_thu'))
      ) order by b.code), '[]'::jsonb) from public.buildings b where b.id = any(ids)),
    'theo_thang', (select coalesce(jsonb_agg(jsonb_build_object(
        'thang', to_char(ms, 'YYYY-MM'), 'toa', code,
        'loai', case when ms > t then 'đặt trước' when ms = date_trunc('month', t)::date then 'tháng này (gồm đêm đã đặt tới cuối tháng)' else 'đã qua' end,
        'phong_theo_dem', rooms, 'dem_co_san', avail, 'dem_ban', sold,
        'cong_suat_pct', case when avail > 0 then round(100.0 * sold / avail, 1) end,
        'doanh_thu', rev, 'hoa_hong', com, 'thuc_nhan', rev - com,
        'adr', case when sold > 0 then round(rev / sold) end,
        'revpar', case when avail > 0 then round(rev / avail) end
      ) order by ms, code), '[]'::jsonb) from m_bld),
    'theo_kenh', (select coalesce(jsonb_agg(jsonb_build_object(
        'thang', to_char(ms, 'YYYY-MM'), 'toa', bcode,
        'kenh', case source when 'booking' then 'Booking.com' when 'trip' then 'Trip.com' when 'agoda' then 'Agoda' when 'truc_tiep' then 'Khách trực tiếp' else 'Kênh khác (Expedia…)' end,
        'dem_ban', sold, 'doanh_thu', rev, 'hoa_hong', com,
        'hoa_hong_pct', case when rev > 0 then round(100.0 * com / rev, 1) end
      ) order by ms, bcode, source), '[]'::jsonb) from (
        select ms, bcode, source, sum(n) sold, round(sum(amount * n / tot)) rev, round(sum(commission * n / tot)) com
          from mrow where n > 0 group by 1, 2, 3) k),
    'theo_loai_phong', (select coalesce(jsonb_agg(jsonb_build_object(
        'toa', bcode, 'loai_phong', rtype, 'dem_ban', sold, 'doanh_thu', rev,
        'adr', case when sold > 0 then round(rev / sold) end,
        'gia_niem_yet_dem', (select rt.nightly_price from public.room_types rt where rt.building_id = k.building_id and rt.name = k.rtype limit 1)
      ) order by bcode, rev desc), '[]'::jsonb) from (
        select building_id, bcode, rtype, sum(n) sold, round(sum(amount * n / tot)) rev from mrow where n > 0 group by 1, 2, 3) k),
    'huy_dat_phong', (select coalesce(jsonb_agg(jsonb_build_object('thang', thang, 'toa', bcode, 'kenh', kenh, 'so_don_huy', n, 'so_dem_huy', dem)
        order by thang, bcode), '[]'::jsonb) from (
        select to_char(st.checkin, 'YYYY-MM') thang, st.bcode,
          case st.source when 'booking' then 'Booking.com' when 'trip' then 'Trip.com' when 'agoda' then 'Agoda' when 'truc_tiep' then 'Khách trực tiếp' else 'Kênh khác' end kenh,
          count(*) n, sum(st.checkout - st.checkin) dem
          from st where st.status = 'huy' and st.checkin between f and e group by 1, 2, 3) h),
    'ti_le_huy', (select jsonb_build_object('so_don', count(*), 'so_don_huy', count(*) filter (where status = 'huy'),
        'pct', case when count(*) > 0 then round(100.0 * count(*) filter (where status = 'huy') / count(*), 1) end)
        from st where st.checkin between f and e)
  ));
end $$;
revoke execute on function public.ai_stays(text, date, date) from public, anon;
grant execute on function public.ai_stays(text, date, date) to authenticated;
