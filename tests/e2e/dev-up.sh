#!/usr/bin/env bash
# Sandbox convenience: start PostgreSQL, Redis and Docker if they aren't running.
pg_isready -q -h localhost || service postgresql start >/dev/null
redis-cli ping >/dev/null 2>&1 || redis-server --daemonize yes >/dev/null
docker info >/dev/null 2>&1 || { (dockerd >/tmp/dockerd.log 2>&1 &); for i in $(seq 1 20); do docker info >/dev/null 2>&1 && break; sleep 1; done; }
pg_isready -h localhost && redis-cli ping && docker info --format 'docker {{.ServerVersion}}'
