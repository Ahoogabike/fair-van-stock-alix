-- The Brussels office (return destination only) becomes the Tanneurs office, a stock holder
UPDATE locations SET name = 'Tanneurs office', kind = 'holder' WHERE id = 'brussels';
