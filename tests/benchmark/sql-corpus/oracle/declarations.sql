-- A declaration section between IS and BEGIN, END with the routine's name, and the `/` line that
-- ends a PL/SQL block.
CREATE OR REPLACE PROCEDURE purge_old IS
  v_count NUMBER;
BEGIN
  SELECT count(*) INTO v_count FROM crates;
  DELETE FROM crates WHERE size = 0;
END purge_old;
/
