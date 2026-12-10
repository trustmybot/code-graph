-- IF NOT EXISTS on a procedure and a function, and a procedure whose body is one statement.
CREATE PROCEDURE IF NOT EXISTS list_crates() SELECT id FROM crates;

CREATE FUNCTION IF NOT EXISTS crate_next(n INT) RETURNS INT RETURN n + 1;
