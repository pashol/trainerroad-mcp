package integration

import (
	"crypto/rand"
	"crypto/rsa"
	"encoding/json"
	"github.com/go-jose/go-jose/v4"
	"github.com/golang-jwt/jwt/v5"
	"github.com/pashol/trainerroad-mcp/internal/gateway"
	"github.com/pashol/trainerroad-mcp/internal/server"
	"github.com/pashol/trainerroad-mcp/internal/tools"
	"github.com/pashol/trainerroad-mcp/internal/tr"
	"golang.org/x/oauth2"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"
)

type M = map[string]any

func TestOAuth(t *testing.T) {
	key, e := rsa.GenerateKey(rand.Reader, 2048)
	if e != nil {
		t.Fatal(e)
	}
	var issuer, nonce string
	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			json.NewEncoder(w).Encode(M{"issuer": issuer, "authorization_endpoint": issuer + "/login", "token_endpoint": issuer + "/token", "jwks_uri": issuer + "/keys", "id_token_signing_alg_values_supported": []string{"RS256"}})
		case "/keys":
			json.NewEncoder(w).Encode(jose.JSONWebKeySet{Keys: []jose.JSONWebKey{{Key: &key.PublicKey, Use: "sig", Algorithm: "RS256"}}})
		case "/token":
			id, e := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{"iss": issuer, "sub": r.FormValue("code"), "aud": "example", "exp": time.Now().Unix() + 300, "iat": time.Now().Unix(), "nonce": nonce}).SignedString(key)
			if e != nil {
				t.Error(e)
			}
			json.NewEncoder(w).Encode(M{"access_token": "example", "token_type": "Bearer", "id_token": id})
		default:
			t.Error(r.URL.Path)
		}
	}))
	defer provider.Close()
	issuer = provider.URL
	d := t.TempDir()
	legacy := d + "/auth.sqlite"
	os.WriteFile(legacy, []byte("legacy fixture"), 0600)
	cfg := gateway.Config{Base: "https://mcp.example.com", Dir: d, Secret: strings.Repeat("x", 40), Bearer: "internal", Issuer: issuer, ClientID: "example", ClientSecret: "secret", Claim: "sub", Allowed: []string{"allowed"}, Scopes: []string{"openid"}}
	start := func() *gateway.Gateway {
		cfg.AllowReconnect = true
		c := tr.New("fixture", "fixture", nil)
		upstream, e := server.New(server.Config{Host: "127.0.0.1", Token: cfg.Bearer}, append(tools.ReadTools(c, time.UTC), tools.WriteTools(c)...))
		if e != nil {
			t.Fatal(e)
		}
		g, e := gateway.New(cfg, upstream)
		if e != nil {
			t.Fatal(e)
		}
		return g
	}
	g := start()
	req := func(method, path, body string, cookie *http.Cookie, token string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, cfg.Base+path, strings.NewReader(body))
		r.Header.Set("Accept", "application/json, text/event-stream")
		if cookie != nil {
			r.AddCookie(cookie)
		}
		if token != "" {
			r.Header.Set("Authorization", "Bearer "+token)
		}
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		if strings.HasPrefix(body, "{") {
			r.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		g.ServeHTTP(w, r)
		return w
	}
	parse := func(w *httptest.ResponseRecorder, status int) M {
		var v M
		if w.Code != status || json.Unmarshal(w.Body.Bytes(), &v) != nil {
			t.Fatalf("unexpected HTTP %d, wanted %d", w.Code, status)
		}
		return v
	}
	if req("POST", "/mcp", "", nil, "").Code != 401 {
		t.Fatal("open")
	}
	if parse(req("GET", "/.well-known/oauth-authorization-server", "", nil, ""), 200)["issuer"] != cfg.Base+"/api/auth" {
		t.Fatal("issuer")
	}
	const root = "/api/auth/oauth2/"
	client := parse(req("POST", root+"register", `{"redirect_uris":["https://client.example.org/callback"],"token_endpoint_auth_method":"none"}`, nil, ""), 201)["client_id"].(string)
	verifier := oauth2.GenerateVerifier()
	authorize := func(user string) string {
		params := url.Values{"client_id": {client}, "response_type": {"code"}, "scope": {"openid offline_access"}, "redirect_uri": {"https://client.example.org/callback"}, "state": {"original"}, "code_challenge_method": {"S256"}, "code_challenge": {oauth2.S256ChallengeFromVerifier(verifier)}}
		w := req("GET", root+"authorize?"+params.Encode(), "", nil, "")
		body := w.Body.String()
		if w.Code != 200 || !strings.Contains(body, `action="/login/start"`) || !strings.Contains(body, "TrainerRoad") || !strings.Contains(body, "wants access to your TrainerRoad") {
			t.Fatal("sign-in page", w.Code)
		}
		if !strings.Contains(w.Header().Get("Content-Security-Policy"), "style-src 'unsafe-inline'") {
			t.Fatal("sign-in page CSP blocks the shared stylesheet")
		}
		m := regexp.MustCompile(`name="id" value="([^"]+)"`).FindStringSubmatch(body)
		if len(m) < 2 {
			t.Fatal("missing flow id")
		}
		cookie := w.Result().Cookies()[0]
		state := m[1]
		r := httptest.NewRequest("POST", cfg.Base+"/login/start", strings.NewReader("id="+state+"&way=oidc"))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		r.Header.Set("Origin", cfg.Base)
		r.AddCookie(cookie)
		w = httptest.NewRecorder()
		g.ServeHTTP(w, r)
		u, _ := url.Parse(w.Header().Get("Location"))
		nonce = u.Query().Get("nonce")
		if w.Code != 302 || nonce == "" || u.Query().Get("state") != state {
			t.Fatal("start redirect", w.Code)
		}
		w = req("GET", "/login/callback?state="+state+"&code="+user, "", cookie, "")
		if user != "allowed" {
			if w.Code != 403 {
				t.Fatal("allowlist")
			}
			return ""
		}
		match := regexp.MustCompile(`name="consent" value="([^"]+)"`).FindStringSubmatch(w.Body.String())
		if len(match) < 2 {
			t.Fatal("missing consent", w.Code)
		}
		if w.Header().Get("Referrer-Policy") != "strict-origin" {
			t.Fatal("consent page must send a real Origin, got Referrer-Policy", w.Header().Get("Referrer-Policy"))
		}
		// Browsers send Origin: null for POSTs from a no-referrer page; the
		// single-use consent token plus SameSite cookie are the real guards.
		r = httptest.NewRequest("POST", cfg.Base+"/login/consent", strings.NewReader("consent="+match[1]))
		r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		r.Header.Set("Origin", "null")
		r.AddCookie(cookie)
		w = httptest.NewRecorder()
		g.ServeHTTP(w, r)
		u, _ = url.Parse(w.Header().Get("Location"))
		if u.Query().Get("state") != "original" {
			t.Fatal("state")
		}
		return u.Query().Get("code")
	}
	authorize("denied")
	exchange := func(code, v string) *httptest.ResponseRecorder {
		return req("POST", root+"token", url.Values{"grant_type": {"authorization_code"}, "client_id": {client}, "code": {code}, "redirect_uri": {"https://client.example.org/callback"}, "code_verifier": {v}}.Encode(), nil, "")
	}
	if exchange(authorize("allowed"), oauth2.GenerateVerifier()).Code != 400 {
		t.Fatal("PKCE")
	}
	code := authorize("allowed")
	tokens := parse(exchange(code, verifier), 200)
	if exchange(code, verifier).Code != 400 || tokens["expires_in"] != float64(3600) {
		t.Fatal("expiry or replay")
	}
	g.Close()
	g = start()
	defer g.Close()
	access := tokens["access_token"].(string)
	for method, params := range map[string]string{"initialize": `{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"fixture","version":"1"}}`, "tools/list": `{}`, "tools/call": `{"name":"get_cache_status","arguments":{}}`} {
		w := req("POST", "/mcp", `{"jsonrpc":"2.0","id":1,"method":"`+method+`","params":`+params+`}`, nil, access)
		result, ok := parse(w, 200)["result"].(M)
		if !ok {
			t.Fatal(method, "missing result")
		}
		switch method {
		case "initialize":
			if result["serverInfo"].(M)["version"] != server.Version {
				t.Fatal("version")
			}
		case "tools/list":
			if len(result["tools"].([]any)) != 25 {
				t.Fatal("tool count")
			}
		case "tools/call":
			if result["structuredContent"].(M)["enabled"] != false {
				t.Fatal("cache")
			}
		}
	}
	var wg sync.WaitGroup
	ch := make(chan *httptest.ResponseRecorder, 4)
	for range 4 {
		wg.Go(func() {
			ch <- req("POST", root+"token", "grant_type=refresh_token&client_id="+client+"&refresh_token="+tokens["refresh_token"].(string), nil, "")
		})
	}
	wg.Wait()
	close(ch)
	var rt string
	for w := range ch {
		v := parse(w, 200)
		if rt != "" && rt != v["refresh_token"] {
			t.Fatal("race")
		}
		rt = v["refresh_token"].(string)
	}
	if rt == tokens["refresh_token"] {
		t.Fatal("no rotation")
	}
	if req("POST", root+"revoke", "client_id="+client+"&token="+rt, nil, "").Code != 200 || req("POST", "/mcp", "", nil, tokens["access_token"].(string)).Code != 401 {
		t.Fatal("revocation")
	}
	if data, _ := os.ReadFile(legacy); string(data) != "legacy fixture" {
		t.Fatal("modified legacy database")
	}
}
