-- DEFINER = user before a function whose body is one RETURN.
CREATE DEFINER='dock'@'%' FUNCTION crate_double(n INT) RETURNS INT DETERMINISTIC RETURN n * 2;
