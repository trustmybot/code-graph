-- A local variable declared in a function's BEGIN ... END body.
CREATE FUNCTION crate_sum(n INT) RETURNS INT DETERMINISTIC
BEGIN
  DECLARE t INT;
  SELECT sum(size) INTO t FROM crates WHERE size > n;
  RETURN t;
END;
