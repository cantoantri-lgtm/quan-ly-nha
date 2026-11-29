-- 121: Tài khoản anh Cấn Toàn Trí là Admin, có tất cả quyền trong app.
-- Quyền thật đến từ perm_super (mức cao nhất mọi chức năng, kể cả Sơ đồ công ty và Bảng lương)
-- cộng vai trò Quản lý (mọi toà, mọi đề nghị, chi tiền, sửa nhà cung cấp...). Nhóm Admin xếp tay để
-- trang Phân quyền hiện đúng nhãn; perm_super vẫn giữ nên không bị giới hạn theo bảng quyền của nhóm Admin.
insert into public.perm_super (user_id) values ('40f6018a-6a6e-48c9-b889-07370962bcaf') on conflict do nothing;
insert into public.flow_admins (user_id) values ('40f6018a-6a6e-48c9-b889-07370962bcaf') on conflict do nothing;
insert into public.perm_user_group (user_id, group_code, updated_at, updated_by)
values ('40f6018a-6a6e-48c9-b889-07370962bcaf', 'admin', now(), '40f6018a-6a6e-48c9-b889-07370962bcaf')
on conflict (user_id) do update set group_code = 'admin', updated_at = now(), updated_by = excluded.updated_by;
