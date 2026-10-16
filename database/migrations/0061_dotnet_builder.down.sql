DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM services WHERE builder = 'dotnet') THEN
    RAISE EXCEPTION 'Cannot remove .NET builder while services use it. Change those services to another builder first.';
  END IF;
END $$;

ALTER TABLE services DROP CONSTRAINT services_builder_check;
ALTER TABLE services ADD CONSTRAINT services_builder_check
  CHECK (builder IN ('dockerfile', 'node', 'static', 'python', 'php', 'go', 'java', 'ruby', 'auto'));
