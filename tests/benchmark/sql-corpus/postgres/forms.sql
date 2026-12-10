-- PostgreSQL routines in the forms the code graph's parser reads: a body in a dollar-quoted or a
-- quoted string, a RETURN body, a BEGIN ATOMIC procedure, OR REPLACE, schema-qualified names, and two
-- overloads of one name.
CREATE FUNCTION crate_count(min_size integer) RETURNS bigint
AS $$ SELECT count(*) FROM crates WHERE size >= min_size $$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION public.crate_label(crate_id integer) RETURNS text
AS 'SELECT label FROM crates WHERE id = $1' LANGUAGE sql;

CREATE FUNCTION heaviest(n integer) RETURNS integer LANGUAGE SQL
RETURN (SELECT max(size) FROM pallets WHERE size > n);

CREATE PROCEDURE restock(s integer) LANGUAGE SQL
BEGIN ATOMIC
  INSERT INTO crates (size) VALUES (s);
END;

CREATE FUNCTION crate_count(label text) RETURNS bigint
AS $$ SELECT count(*) FROM crates WHERE label = $1 $$ LANGUAGE sql;

SELECT crate_count(3);
