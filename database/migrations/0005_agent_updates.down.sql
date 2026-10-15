DROP TABLE IF EXISTS agent_rollout_nodes, agent_rollouts, agent_release_files, agent_releases CASCADE;
ALTER TABLE nodes DROP COLUMN IF EXISTS update_channel, DROP COLUMN IF EXISTS update_hold;
DELETE FROM platform_settings WHERE key = 'updates';
