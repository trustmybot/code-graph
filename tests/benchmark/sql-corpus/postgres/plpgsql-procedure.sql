-- A procedure whose body is a PL/pgSQL string after AS; the statement after it is read.
CREATE PROCEDURE clear_moves(n integer) LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM crate_moves WHERE crate_id = n;
END;
$$;

SELECT id FROM crates;
