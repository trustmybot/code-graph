-- No routine is defined here: a table, a view, a call and a DROP of a function.
CREATE TABLE crates (id integer PRIMARY KEY, size integer, label text);
CREATE VIEW heavy_crates AS SELECT id FROM crates WHERE size > 9;
SELECT crate_count(3) FROM crates;
DROP FUNCTION crate_count;
