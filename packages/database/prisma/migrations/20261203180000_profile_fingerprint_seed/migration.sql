ALTER TABLE "BrowserProfile"
ADD COLUMN "fingerprintSeed" INTEGER;

-- Deterministically assign each existing profile a stable positive 32-bit seed.
UPDATE "BrowserProfile"
SET "fingerprintSeed" = GREATEST(
  1,
  (('x' || substr(md5("id"::text), 1, 8))::bit(32)::int & 2147483647)
)
WHERE "fingerprintSeed" IS NULL;
