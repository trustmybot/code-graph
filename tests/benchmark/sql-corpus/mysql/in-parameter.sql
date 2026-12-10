-- An IN parameter.
CREATE PROCEDURE clear_crate(IN cid INT)
BEGIN
  DELETE FROM crate_moves WHERE crate_id = cid;
END;
