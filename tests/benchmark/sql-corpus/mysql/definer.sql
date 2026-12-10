-- DEFINER = user before the kind, as mysqldump writes it.
CREATE DEFINER=`dock`@`localhost` PROCEDURE weigh_crates()
BEGIN
  SELECT sum(size) FROM crates;
END;
