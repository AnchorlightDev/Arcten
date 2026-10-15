Tiny static HTTP server used as a managed test workload (`lodestar/probe:test`).
Built from scratch so tests don't need a registry:

    cd tests/e2e/fixtures/probe && CGO_ENABLED=0 go build -ldflags="-s -w" -o probe . && docker build -t lodestar/probe:test .
