package server

import (
	"context"
	"encoding/json"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestEnvironment(t *testing.T) {
	for k, v := range map[string]string{"TRAINERROAD_USERNAME": "test", "TRAINERROAD_PASSWORD": "test", "HOST": "127.0.0.1", "PORT": "3000", "SESAMCP_CONFIG": "", "TR_CACHE_MAX_MB": "1024", "TR_TIMEZONE": "Europe/Zurich"} {
		t.Setenv(k, v)
	}
	c, err := Load()
	if err != nil || c.Address() != "127.0.0.1:3000" || c.MaxBytes != 1<<30 {
		t.Fatal(err)
	}
	for key, bad := range map[string]string{"PORT": "65536", "TR_CACHE_MAX_MB": "0", "TRAINERROAD_PASSWORD": "", "TR_TIMEZONE": "Bad/Zone"} {
		t.Run(key, func(t *testing.T) {
			t.Setenv(key, bad)
			if _, err := Load(); err == nil {
				t.Fatal("accepted invalid config")
			}
		})
	}
	t.Setenv("HOST", "0.0.0.0")
	t.Setenv("MCP_AUTH_TOKEN", "test")
	t.Setenv("SESAMCP_CONFIG", "test.yaml")
	if _, err := Load(); err == nil {
		t.Fatal("exposed upstream")
	}
}

func TestTransport(t *testing.T) {
	var defs []mcp.Tool
	if err := json.Unmarshal(contract, &defs); err != nil || len(defs) != 25 {
		t.Fatal(err, len(defs))
	}
	var tools []Tool
	for _, d := range defs {
		tools = append(tools, Tool{d.Name, func(context.Context, map[string]any) (any, error) { return map[string]any{"called": true}, nil }})
	}
	if _, err := New(Config{Host: "0.0.0.0"}, tools); err == nil {
		t.Fatal("unsafe bind")
	}
	h, err := New(Config{Host: "127.0.0.1", Token: "test"}, tools)
	if err != nil {
		t.Fatal(err)
	}
	request := func(path, token, body string, status int) string {
		r := httptest.NewRequest("POST", path, strings.NewReader(body))
		if path != "/mcp" {
			r.Method = "GET"
		}
		r.Header.Set("Authorization", "Bearer "+token)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("Accept", "application/json, text/event-stream")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != status {
			t.Fatal(w.Code, w.Body.String())
		}
		return w.Body.String()
	}
	request("/healthz", "", "", 200)
	request("/mcp", "bad", "", 401)
	body := request("/mcp", "test", `{"jsonrpc":"2.0","id":1,"method":"tools/list"}`, 200)
	var result struct{ Result struct{ Tools []mcp.Tool } }
	if err := json.Unmarshal([]byte(body), &result); err != nil || len(result.Result.Tools) != 25 {
		t.Fatal(err, body)
	}
	for i, d := range defs {
		a, _ := json.Marshal(d)
		b, _ := json.Marshal(result.Result.Tools[i])
		if string(a) != string(b) {
			t.Fatal(d.Name)
		}
	}
	body = request("/mcp", "test", `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"schedule_workout","arguments":{}}}`, 200)
	if !strings.Contains(body, `"isError":true`) || strings.Contains(body, "called") {
		t.Fatal(body)
	}
}
