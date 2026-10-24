-- Automatic port detection: after a deploy starts, the agent finds the port the app actually
-- listens on (if it ignores PORT), routes there, and the worker saves it back to services.port.
-- Existing services keep their fixed port; new services default to detection in the API.
ALTER TABLE services ADD COLUMN port_auto boolean NOT NULL DEFAULT false;
