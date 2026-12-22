-- Julia holds no stock: remove her buffer location (history in movements stays)
UPDATE people SET location_id = NULL WHERE location_id = 'julia';
UPDATE locations SET home_holder_id = NULL WHERE home_holder_id = 'julia';
DELETE FROM stock WHERE location_id = 'julia';
DELETE FROM locations WHERE id = 'julia';
