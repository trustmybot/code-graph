-- A MySQL procedure with a BEGIN ... END body holding `;`, an IF block and a CASE statement; the
-- statement after it is read.
CREATE PROCEDURE move_crate(cid INT)
BEGIN
  UPDATE crates SET size = 0 WHERE id = cid;
  IF cid > 0 THEN
    INSERT INTO crate_moves (crate_id) VALUES (cid);
  END IF;
END;

SELECT id FROM crates;
