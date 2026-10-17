ALTER TABLE services
  ADD COLUMN deploy_strategy text NOT NULL DEFAULT 'blue_green' CHECK (deploy_strategy IN ('blue_green', 'recreate')),
  ADD COLUMN stabilisation_s integer NOT NULL DEFAULT 30 CHECK (stabilisation_s BETWEEN 0 AND 1800);
