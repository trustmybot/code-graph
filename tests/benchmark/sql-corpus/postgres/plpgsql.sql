-- A PL/pgSQL body: the code graph makes the node and reads no table in it.
CREATE FUNCTION bump_size() RETURNS trigger AS $$
BEGIN
  UPDATE crates SET size = size + 1;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
