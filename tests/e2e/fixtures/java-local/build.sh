#!/usr/bin/env bash
# Sandbox-only: builds a minimal Java 21 runtime image (lodestar/java:21) from the host's
# OpenJDK when Docker Hub (eclipse-temurin) is unreachable. CI and real nodes use eclipse-temurin.
set -euo pipefail
JDK=${JDK:-$(dirname "$(dirname "$(readlink -f "$(command -v java)")")")}
TAG=${1:-lodestar/java:21}
root=$(mktemp -d)
mkdir -p "$root/opt/java" "$root/tmp" "$root/etc" "$root/bin"
cp -rL "$JDK"/. "$root/opt/java/" 2>/dev/null || true
rm -rf "$root/opt/java/lib/src.zip" "$root/opt/java/jmods" "$root/opt/java/demo" "$root/opt/java/man"
# Copy every shared library the JDK needs (and the loader).
for f in $(find -L "$root/opt/java" -name '*.so' -o -path '*/bin/java'); do ldd "$f" 2>/dev/null | grep -oE '/[^ ]+' || true; done | sort -u | while read -r lib; do
  if [ -e "$lib" ]; then mkdir -p "$root$(dirname "$lib")"; cp -L "$lib" "$root$lib"; fi
done
# Java needs a CA store for HTTPS and an /etc/passwd for user lookups.
mkdir -p "$root/etc/ssl/certs/java" && cp -L /etc/ssl/certs/java/cacerts "$root/etc/ssl/certs/java/cacerts" 2>/dev/null || true
echo 'root:x:0:0::/root:/bin/false' > "$root/etc/passwd"; echo 'mc:x:1000:1000::/data:/bin/false' >> "$root/etc/passwd"
chmod 1777 "$root/tmp"
tar -C "$root" -c . | docker import -c 'ENV PATH=/opt/java/bin JAVA_HOME=/opt/java' -c 'WORKDIR /data' - "$TAG" >/dev/null
rm -rf "$root"
echo "built $TAG"
