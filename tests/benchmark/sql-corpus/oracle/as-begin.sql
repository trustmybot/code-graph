-- Oracle procedures whose body starts at AS BEGIN, with and without OR REPLACE and parameters.
CREATE PROCEDURE clear_moves AS BEGIN DELETE FROM crate_moves; END;

CREATE OR REPLACE PROCEDURE restock (n IN NUMBER) AS
BEGIN
  INSERT INTO crates (size) VALUES (n);
END;
