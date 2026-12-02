ALTER TABLE stores ADD COLUMN city VARCHAR(60) NOT NULL DEFAULT '' AFTER address;
ALTER TABLE stores ADD COLUMN lat DECIMAL(10,6) NULL AFTER city;
ALTER TABLE stores ADD COLUMN lng DECIMAL(10,6) NULL AFTER lat;
UPDATE stores SET city='西咸新区', lat=34.305000, lng=108.765000 WHERE name LIKE '%沣西吾悦%';
UPDATE stores SET city='咸阳', lat=34.329600, lng=108.709100 WHERE name LIKE '%咸阳%';
UPDATE stores SET city='阎良', lat=34.664900, lng=109.235600 WHERE name LIKE '%阎良%';
UPDATE stores SET city='临潼', lat=34.365000, lng=109.207200 WHERE name LIKE '%华清池%';
UPDATE stores SET city='渭南', lat=34.506489, lng=109.473180 WHERE name LIKE '%渭南%';
