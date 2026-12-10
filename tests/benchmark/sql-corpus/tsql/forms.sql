-- SQL Server routines: CREATE OR ALTER PROCEDURE ... AS BEGIN ... END, a procedure of one statement,
-- an AS RETURN function and an AS BEGIN ... END function, with schema-qualified names.
CREATE OR ALTER PROCEDURE dbo.purge_crates (@min INT) AS
BEGIN
  DELETE FROM crates WHERE size < @min;
END;

CREATE PROCEDURE dbo.list_crates AS SELECT * FROM crates;

CREATE FUNCTION dbo.big_crates (@n INT) RETURNS TABLE
AS RETURN (SELECT id FROM crates WHERE size > @n);

CREATE FUNCTION dbo.total_size (@n INT) RETURNS INT AS
BEGIN
  DECLARE @t INT;
  SELECT @t = sum(size) FROM crates;
  RETURN @t;
END;

SELECT * FROM shelves;
