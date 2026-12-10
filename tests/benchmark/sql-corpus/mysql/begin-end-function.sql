-- A MySQL function: RETURNS, a characteristic, and a BEGIN ... END body.
CREATE FUNCTION crate_total(n INT) RETURNS INT DETERMINISTIC
BEGIN
  RETURN (SELECT count(*) FROM crates WHERE size > n);
END;
