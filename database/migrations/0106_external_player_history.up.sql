-- Player counts of servers at a hosting provider, kept over time so Arcten can tell when a server is quiet.
-- The provider sync adds one row per server about every five minutes while the server is online.
CREATE TABLE external_server_player_samples (
    binding_id     uuid NOT NULL REFERENCES external_server_bindings(id) ON DELETE CASCADE,
    sampled_at     timestamptz NOT NULL DEFAULT now(),
    players_online integer NOT NULL CHECK (players_online >= 0),
    PRIMARY KEY (binding_id, sampled_at)
);
