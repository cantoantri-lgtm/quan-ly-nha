-- 185: Khoản thu khác đặt tên giống khoản chi để đối chiếu (26/12/2026, anh Trí)
--  "Tiền điện" → "Điện" (đổi cả danh mục và các khoản thu khác đã ghi), thêm "Nước".
--  Thuế suất mặc định theo dòng tương ứng trên hoá đơn phòng (SQL 058): điện 8%, nước 5%.
--  Sổ thu chi đã gộp theo tên Điện / Nước từ SQL 184.

update public.catalog_items
   set name = 'Điện', note = 'Thu tiền điện ngoài hoá đơn phòng (mặt bằng, quán). Cùng tên khoản chi Điện để đối chiếu', updated_at = now()
 where kind = 'thu_khac' and lower(btrim(name)) = 'tiền điện'
   and not exists (select 1 from public.catalog_items c where c.kind = 'thu_khac' and lower(btrim(c.name)) = 'điện');

update public.building_incomes set category = 'Điện' where lower(btrim(category)) = 'tiền điện';

insert into public.catalog_items (kind, name, report_group, vat_rate, sort, is_system, note)
select 'thu_khac', 'Nước', 'pt', 5, 36, false, 'Thu tiền nước ngoài hoá đơn phòng (mặt bằng, quán). Cùng tên khoản chi Nước để đối chiếu'
where not exists (select 1 from public.catalog_items c where c.kind = 'thu_khac' and lower(btrim(c.name)) in ('nước', 'tiền nước'));
