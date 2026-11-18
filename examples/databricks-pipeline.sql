-- Lakeflow declarative pipeline: bronze, silver and gold layers.

CREATE OR REFRESH STREAMING TABLE main.pipeline.raw_events
COMMENT 'Raw click events loaded from cloud storage'
AS SELECT *, _metadata.file_path AS source_file
FROM STREAM read_files('/Volumes/main/landing/events/', format => 'json');

CREATE OR REFRESH STREAMING TABLE main.pipeline.clean_events (
    CONSTRAINT valid_user EXPECT (user_id IS NOT NULL) ON VIOLATION DROP ROW
)
AS SELECT
    event_id,
    user_id,
    lower(event_type) AS event_type,
    payload:page.url::string AS page_url,
    to_timestamp(event_ts) AS event_ts
FROM STREAM(main.pipeline.raw_events)
WHERE event_type IS NOT NULL;

CREATE OR REFRESH MATERIALIZED VIEW main.pipeline.daily_active_users
AS SELECT date_trunc('DAY', event_ts) AS activity_date, count(DISTINCT user_id) AS active_users
FROM main.pipeline.clean_events
GROUP BY ALL;

CREATE OR REPLACE TEMPORARY VIEW top_pages AS
SELECT page_url, count(*) AS views
FROM main.pipeline.clean_events
GROUP BY page_url
QUALIFY row_number() OVER (ORDER BY count(*) DESC) <= 10;

WITH recent AS (
    SELECT * FROM main.pipeline.clean_events
    WHERE event_ts >= current_timestamp() - INTERVAL 1 DAY
)
INSERT OVERWRITE main.reporting.recent_page_views
SELECT page_url, count(*) AS views FROM recent GROUP BY ALL;
