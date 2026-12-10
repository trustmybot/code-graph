-- Batches ended by GO: a procedure with no `;`, and the batch after it.
CREATE PROCEDURE [dbo].[list_pallets] @min INT AS
SELECT * FROM pallets WHERE size > @min
GO

SELECT * FROM shelves
GO
