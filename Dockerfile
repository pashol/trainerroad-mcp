FROM golang:1.27.5-alpine AS build
RUN apk add --no-cache build-base
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download && go mod verify
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=1 go build -trimpath -ldflags="-s -w" -o /trainerroad-mcp ./cmd/trainerroad-mcp

FROM alpine:3.23
RUN apk add --no-cache ca-certificates && addgroup -g 1000 app && adduser -D -u 1000 -G app app && mkdir /data && chown app:app /data
COPY --from=build /trainerroad-mcp /usr/local/bin/trainerroad-mcp
USER 1000:1000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD if [ -n "$SESAMCP_CONFIG" ]; then p="${MCP_PORT:-8081}"; else p="${PORT:-3000}"; fi; wget -qO- "http://127.0.0.1:$p/health" >/dev/null || exit 1
ENTRYPOINT ["/usr/local/bin/trainerroad-mcp"]
