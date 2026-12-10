-- Procedure parameters written without parentheses.
CREATE PROCEDURE dbo.move_crate @id INT, @size INT AS
UPDATE crates SET size = @size WHERE id = @id;
