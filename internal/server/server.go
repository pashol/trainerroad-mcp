package server

import (
	"context"
	"crypto/subtle"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/google/jsonschema-go/jsonschema"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"net"
	"net/http"
	"strings"
)

//go:embed testdata/contract.json
var contract []byte

type Tool struct {
	Name string
	Run  func(context.Context, map[string]any) (any, error)
}

func New(cfg Config, tools []Tool) (http.Handler, error) {
	if cfg.Host != "localhost" && !net.ParseIP(strings.Trim(cfg.Host, "[]")).IsLoopback() && strings.TrimSpace(cfg.Token) == "" {
		return nil, errors.New("non-loopback host requires MCP_AUTH_TOKEN")
	}
	var defs []mcp.Tool
	if err := json.Unmarshal(contract, &defs); err != nil {
		return nil, err
	}
	handlers := map[string]Tool{}
	for _, t := range tools {
		if t.Run == nil || handlers[t.Name].Run != nil {
			return nil, fmt.Errorf("invalid tool %s", t.Name)
		}
		handlers[t.Name] = t
	}
	s := mcp.NewServer(&mcp.Implementation{Name: "trainerroad-mcp", Version: "0.5.0"}, nil)
	for _, d := range defs {
		t, ok := handlers[d.Name]
		if !ok {
			continue
		}
		delete(handlers, d.Name)
		raw, err := json.Marshal(d.InputSchema)
		if err != nil {
			return nil, err
		}
		var schema jsonschema.Schema
		if err = json.Unmarshal(raw, &schema); err != nil {
			return nil, err
		}
		// The exported draft-07 schemas use the subset shared with 2020-12.
		schema.Schema = ""
		validator, err := schema.Resolve(nil)
		if err != nil {
			return nil, err
		}
		s.AddTool(&d, func(ctx context.Context, r *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			args := map[string]any{}
			if len(r.Params.Arguments) > 0 {
				if err := json.Unmarshal(r.Params.Arguments, &args); err != nil {
					return failure("invalid arguments"), nil
				}
			}
			if err := validator.Validate(args); err != nil {
				return failure(err.Error()), nil
			}
			out, err := t.Run(ctx, args)
			if err != nil {
				return failure(err.Error()), nil
			}
			b, err := json.MarshalIndent(out, "", "  ")
			if err != nil {
				return failure("invalid result"), nil
			}
			return &mcp.CallToolResult{Content: []mcp.Content{&mcp.TextContent{Text: string(b)}}, StructuredContent: out}, nil
		})
	}
	if len(handlers) > 0 {
		return nil, errors.New("unrecognized tool")
	}
	transport := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server { return s }, &mcp.StreamableHTTPOptions{Stateless: true, JSONResponse: true})
	mux := http.NewServeMux()
	for _, path := range []string{"GET /health", "GET /healthz"} {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"ok":true,"upstream":"unknown"}`)
		})
	}
	mux.HandleFunc("/mcp", func(w http.ResponseWriter, r *http.Request) {
		if cfg.Token != "" && subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), []byte("Bearer "+cfg.Token)) != 1 {
			http.Error(w, "unauthorized", 401)
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		transport.ServeHTTP(w, r)
	})
	return mux, nil
}
func failure(msg string) *mcp.CallToolResult {
	return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: msg}}}
}
