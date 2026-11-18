-- dialect: Databricks
-- Core Databricks SQL with Unity Catalog identifiers.
CREATE TABLE `Main`.`Sales`.`Orders` (
    id BIGINT,
    customer_id BIGINT,
    amount DECIMAL(10, 2)
);

CREATE VIEW main.sales.large_orders AS
SELECT id, customer_id, amount
FROM main.sales.orders
WHERE amount > 100;

WITH `RecentOrders` AS (
    SELECT id, customer_id, amount
    FROM `Main`.`Sales`.`Orders`
    WHERE amount > 100
)
SELECT r.id, c.name, r.amount
FROM recentorders r
JOIN main.sales.customers c ON r.customer_id = c.id
ORDER BY r.amount DESC
LIMIT 20;
