#!/usr/bin/env bash
# Builds the test server jar (tests/e2e/fixtures/mc-test-server/lodestar-test-server.jar).
set -euo pipefail
cd "$(dirname "$0")"
rm -rf out && mkdir out
javac -d out TestServer.java
printf 'Main-Class: TestServer\n' > out/MANIFEST.MF
jar cfm lodestar-test-server.jar out/MANIFEST.MF -C out .
rm -rf out
sha256sum lodestar-test-server.jar
