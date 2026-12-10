-- BigQuery routines: IF NOT EXISTS, TEMP, OR REPLACE, a query body, an expression body and a body in
-- JavaScript.
CREATE FUNCTION IF NOT EXISTS dock.crate_weight(x INT64) RETURNS INT64
AS ((SELECT max(size) FROM crates WHERE size < x));

CREATE TEMP FUNCTION js_add(x FLOAT64) RETURNS FLOAT64 LANGUAGE js AS "return x + 1;";

CREATE OR REPLACE FUNCTION dock.square(x INT64) AS (x * x);

SELECT dock.square(2);
