-- A function with RETURN type in its header.
CREATE OR REPLACE FUNCTION crate_mass (n NUMBER) RETURN NUMBER IS
BEGIN
  RETURN n * 2;
END;
/
