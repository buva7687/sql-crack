-- Delta Lake tables on Unity Catalog: upserts, partition replacement,
-- time travel, semi/anti joins, LATERAL VIEW and table maintenance.

CREATE OR REPLACE TABLE main.sales.orders (
    order_id BIGINT GENERATED ALWAYS AS IDENTITY,
    customer_id BIGINT NOT NULL,
    order_ts TIMESTAMP,
    status STRING,
    items ARRAY<STRUCT<sku: STRING, qty: INT>>,
    attributes MAP<STRING, STRING>
)
USING DELTA
CLUSTER BY (customer_id)
TBLPROPERTIES ('delta.enableChangeDataFeed' = 'true');

MERGE INTO main.sales.orders AS t
USING main.staging.order_updates AS s
ON t.order_id = s.order_id
WHEN MATCHED AND s.status = 'cancelled' THEN DELETE
WHEN MATCHED THEN UPDATE SET *
WHEN NOT MATCHED THEN INSERT *
WHEN NOT MATCHED BY SOURCE AND t.order_ts < current_date() - INTERVAL 2 YEARS THEN DELETE;

INSERT INTO main.sales.orders REPLACE WHERE order_ts >= '2026-11-01'
SELECT * FROM main.staging.november_orders;

-- Orders whose status changed since table version 12.
SELECT cur.order_id, cur.status AS current_status, prev.status AS previous_status
FROM main.sales.orders AS cur
JOIN main.sales.orders VERSION AS OF 12 AS prev ON cur.order_id = prev.order_id
WHERE cur.status <> prev.status;

-- Customers with no orders in the last 90 days.
SELECT c.customer_id, c.email
FROM main.sales.customers c
LEFT ANTI JOIN main.sales.orders o
    ON o.customer_id = c.customer_id AND o.order_ts >= current_date() - INTERVAL 90 DAYS;

-- One row per ordered item.
SELECT o.order_id, item.sku, item.qty
FROM main.sales.orders o
LATERAL VIEW explode(o.items) exploded AS item;

OPTIMIZE main.sales.orders ZORDER BY (order_ts);
VACUUM main.sales.orders RETAIN 168 HOURS;
DESCRIBE HISTORY main.sales.orders;
