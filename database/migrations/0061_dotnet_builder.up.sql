ALTER TABLE services DROP CONSTRAINT services_builder_check;
ALTER TABLE services ADD CONSTRAINT services_builder_check
  CHECK (builder IN ('dockerfile', 'node', 'static', 'python', 'php', 'go', 'java', 'ruby', 'dotnet', 'auto'));
