-- OR REPLACE before PROCEDURE, with a PL/pgSQL body in a dollar-quoted string.
CREATE OR REPLACE PROCEDURE restock_all(n integer) LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO crates (size) VALUES (n);
END;
$$;
