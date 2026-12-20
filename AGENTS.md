# Production releases

For QNAP deployments always use the versioned GHCR image. Never substitute a
local build, `docker save`/`load`, or `latest` without explicit user approval.

1. For Go releases set `internal/version/version.go` to the tag version, run
   `go mod verify`, `go test -race ./...`, `go vet ./...`, `go build ./...`
   and the local Docker integration suite. For Node releases update package
   and lockfile versions, run tests, typecheck and build. Check
   that the release contains no secrets or private deployment configuration.
2. Push the approved `main` commit and matching `vX.Y.Z` tag. Wait for the
   GitHub Actions `docker` workflow to succeed for that exact commit.
3. Pull `ghcr.io/pashol/trainerroad-mcp:X.Y.Z` on QNAP and verify its OCI
   revision. If publishing, pulling or verification fails, stop and report it.
4. Back up Compose, pin the image and recreate only `trainerroad` with
   `--no-deps`. Preserve OAuth data, mounts and configuration.
5. Verify container health, MCP version and tool registration. Roll back on
   failure. Never print credentials or commit local connection details.
