-- Purchase orders can now be edited.
--
-- Who may edit: owner/manager, or whoever issued the order — the same people
-- who may delete it.
--
-- The app updates the existing item rows in place (receipts point at them), so
-- the item table needs update and delete policies; it only had select/insert.

-- Keeps the lines in the order they are shown on the form: rows that have been
-- updated would otherwise come back in a different order.
alter table purchase_order_items add column if not exists sort_order integer not null default 0;

drop policy if exists purchase_orders_update on purchase_orders;
create policy purchase_orders_update on purchase_orders for update
  using (my_role() in ('owner', 'manager') or ordered_by = auth.uid())
  with check (my_role() in ('owner', 'manager') or ordered_by = auth.uid());

drop policy if exists purchase_order_items_update on purchase_order_items;
create policy purchase_order_items_update on purchase_order_items for update
  using (exists (
    select 1 from purchase_orders o
    where o.id = order_id and (my_role() in ('owner', 'manager') or o.ordered_by = auth.uid())
  ))
  with check (exists (
    select 1 from purchase_orders o
    where o.id = order_id and (my_role() in ('owner', 'manager') or o.ordered_by = auth.uid())
  ));

drop policy if exists purchase_order_items_delete on purchase_order_items;
create policy purchase_order_items_delete on purchase_order_items for delete
  using (exists (
    select 1 from purchase_orders o
    where o.id = order_id and (my_role() in ('owner', 'manager') or o.ordered_by = auth.uid())
  ));
