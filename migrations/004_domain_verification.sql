-- Domain ownership verification: a random token published as a TXT record.

ALTER TABLE domains ADD COLUMN verification_token TEXT;
