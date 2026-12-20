package integration

import (
	"crypto/rand"
	"encoding/json"
	"github.com/pashol/trainerroad-mcp/internal/server"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestContainer(t *testing.T) {
	image := os.Getenv("TR_TEST_IMAGE")
	if image == "" {
		t.Skip("set TR_TEST_IMAGE for local Docker checks")
	}
	docker := func(args ...string) string {
		t.Helper()
		out, e := exec.Command("docker", args...).CombinedOutput()
		if e != nil {
			t.Fatalf("docker %s: %s", args[0], out)
		}
		return strings.TrimSpace(string(out))
	}
	docker("image", "inspect", "--format", "{{.Id}}", image)
	for _, mode := range []string{"standalone", "gateway"} {
		t.Run(mode, func(t *testing.T) {
			token := rand.Text()
			port := "3000"
			env := []string{"-e", "TRAINERROAD_USERNAME=fixture", "-e", "TRAINERROAD_PASSWORD=fixture", "-e", "MCP_AUTH_TOKEN=" + token}
			if mode == "gateway" {
				port = "8081"
				path, _ := filepath.Abs("../sesamcp.yaml.example")
				env = append(env, "--mount", "type=bind,src="+path+",dst=/config/service.yaml,readonly", "--tmpfs", "/data:uid=1000,gid=1000,mode=0700", "-e", "SESAMCP_CONFIG=/config/service.yaml", "-e", "MCP_BASE_URL=https://example.org", "-e", "MCP_OAUTH_SECRET="+rand.Text()+rand.Text(), "-e", "OIDC_CLIENT_ID=test", "-e", "OIDC_CLIENT_SECRET=test", "-e", "OIDC_ALLOWED_USER=test")
			} else {
				env = append(env, "-e", "HOST=0.0.0.0")
			}
			args := append([]string{"run", "-d", "--pull=never", "--read-only", "--cap-drop=ALL", "-p", "127.0.0.1::" + port}, env...)
			id := docker(append(args, image)...)
			defer exec.Command("docker", "rm", "-f", id).Run()
			addr := "http://" + docker("port", id, port+"/tcp")
			client := http.Client{Timeout: 3 * time.Second}
			for deadline := time.Now().Add(10 * time.Second); ; {
				res, e := client.Get(addr + "/health")
				if e == nil {
					res.Body.Close()
					if res.StatusCode == 200 {
						break
					}
				}
				if time.Now().After(deadline) {
					t.Fatal("startup failed", docker("logs", id))
				}
				time.Sleep(100 * time.Millisecond)
			}
			request := func(method string, auth bool, status int) M {
				params := `{}`
				if method == "initialize" {
					params = `{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"container-test","version":"1"}}`
				}
				if method == "tools/call" {
					params = `{"name":"get_cache_status","arguments":{}}`
				}
				r, _ := http.NewRequest("POST", addr+"/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"`+method+`","params":`+params+`}`))
				r.Header.Set("Content-Type", "application/json")
				r.Header.Set("Accept", "application/json, text/event-stream")
				if auth {
					r.Header.Set("Authorization", "Bearer "+token)
				}
				res, e := client.Do(r)
				if e != nil {
					t.Fatal(e)
				}
				defer res.Body.Close()
				if res.StatusCode != status {
					t.Fatalf("%s: %d", method, res.StatusCode)
				}
				var v M
				json.NewDecoder(res.Body).Decode(&v)
				return v
			}
			request("tools/list", false, 401)
			if mode == "gateway" {
				request("tools/list", true, 401)
				for path, key := range map[string]string{"/.well-known/oauth-authorization-server/api/auth": "issuer", "/.well-known/oauth-protected-resource/mcp": "resource"} {
					res, e := client.Get(addr + path)
					if e != nil {
						t.Fatal(e)
					}
					var metadata M
					e = json.NewDecoder(res.Body).Decode(&metadata)
					res.Body.Close()
					if e != nil || res.StatusCode != 200 || metadata[key] == nil {
						t.Fatal("missing OAuth metadata", key)
					}
					t.Log(key, metadata[key])
				}
				if docker("inspect", "-f", "{{len .NetworkSettings.Ports}}", id) != "1" {
					t.Fatal("unexpected ports")
				}
			} else {
				info := request("initialize", true, 200)["result"].(M)["serverInfo"].(M)
				if info["version"] != server.Version {
					t.Fatal("unexpected server version", info["version"])
				}
				result := request("tools/list", true, 200)["result"].(M)
				if len(result["tools"].([]any)) != 25 {
					t.Fatal("tool count")
				}
				if request("tools/call", true, 200)["result"].(M)["structuredContent"].(M)["enabled"] != false {
					t.Fatal("standalone cache")
				}
				t.Logf("MCP %s; 25 registered tools; get_cache_status succeeded", server.Version)
			}
			t.Log(docker("exec", id, "grep", "VmRSS", "/proc/1/status"))
			// A reverse proxy may preconnect before SIGTERM without sending headers.
			conn, e := net.DialTimeout("tcp", strings.TrimPrefix(addr, "http://"), time.Second)
			if e != nil {
				t.Fatal(e)
			}
			defer conn.Close()
			if _, e = conn.Write([]byte("GET /health HTTP/1.1\r\n")); e != nil {
				t.Fatal(e)
			}
			docker("stop", "-t", "8", id)
			if docker("inspect", "-f", "{{.State.ExitCode}}", id) != "0" {
				t.Fatal("shutdown", docker("logs", id))
			}
		})
	}
}
