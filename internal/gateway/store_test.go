package gateway

import (
	"crypto/rand"
	"crypto/rsa"
	"database/sql"
	"github.com/go-jose/go-jose/v4"
	"github.com/golang-jwt/jwt/v5"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRedirectMatching(t *testing.T) {
	registered := []string{"http://127.0.0.1/callback", "http://localhost/callback", "https://client.example.org/callback"}
	for target, want := range map[string]bool{
		"http://127.0.0.1:43313/callback":          true, // OpenCode: registered without port, sent with random port
		"http://localhost:8080/callback":           true,
		"http://127.0.0.1/callback":                true,
		"https://client.example.org/callback":      true,
		"http://127.0.0.1:43313/other":             false,
		"https://evil.example.org/callback":        false,
		"https://client.example.org:8443/callback": false,
	} {
		if got := redirectAllowed(registered, target); got != want {
			t.Errorf("%s: got %v, want %v", target, got, want)
		}
	}
}

func fixture(t *testing.T) *Gateway {
	t.Helper()
	cfg := Config{Base: "https://example.org", Dir: t.TempDir(), Secret: rand.Text() + rand.Text(), Bearer: "test", Issuer: "https://issuer.example.org", ClientID: "test", ClientSecret: "test", Claim: "sub", Allowed: []string{"test"}}
	g, e := New(cfg, nil)
	if e != nil {
		t.Fatal(e)
	}
	t.Cleanup(g.Close)
	return g
}
func TestClientAssertions(t *testing.T) {
	g := fixture(t)
	key, e := rsa.GenerateKey(rand.Reader, 2048)
	if e != nil {
		t.Fatal(e)
	}
	keys := jose.JSONWebKeySet{Keys: []jose.JSONWebKey{{Key: &key.PublicKey}}}
	c := client{ID: "client"}
	now := time.Now().Unix()
	sign := func(jti string, skew, ttl int64) string {
		raw, e := jwt.NewWithClaims(jwt.SigningMethodRS256, jwt.MapClaims{"iss": c.ID, "sub": c.ID, "aud": g.cfg.Base + root + "token", "jti": jti, "iat": now, "nbf": now + skew, "exp": now + ttl}).SignedString(key)
		if e != nil {
			t.Fatal(e)
		}
		return raw
	}
	good := sign("first", 29, 300)
	if !g.assertion(c, good, keys) || g.assertion(c, good, keys) || g.assertion(c, sign("second", 60, 300), keys) || g.assertion(c, sign("third", -30, -1), keys) {
		t.Fatal("assertion tolerance, expiry or replay")
	}
}
func TestLateRefreshReplay(t *testing.T) {
	g := fixture(t)
	c := client{ID: "test", Method: "none"}
	if e := g.save("client:test", struct{ Client client }{c}, time.Hour); e != nil {
		t.Fatal(e)
	}
	a := grant{Client: c.ID, Family: "f", Subject: "test", Scope: "offline_access", Policy: g.policy()}
	if e := g.update(func(tx transaction) error {
		if _, e := g.issue(tx, a); e != nil {
			return e
		}
		a.Rotated = time.Now().Add(-31 * time.Second).UnixNano()
		return tx.put("refresh:old", a, time.Hour)
	}); e != nil {
		t.Fatal(e)
	}
	r := httptest.NewRequest("POST", root+"token", strings.NewReader("grant_type=refresh_token&client_id=test&refresh_token=old"))
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	w := httptest.NewRecorder()
	g.ServeHTTP(w, r)
	var alive bool
	if w.Code != 400 || g.load("family:f", &alive, false) == nil {
		t.Fatal("family still valid")
	}
}
func TestExistingStorePreserved(t *testing.T) {
	g := fixture(t)
	legacy, e := sql.Open("sqlite3", filepath.Join(g.cfg.Dir, "auth.sqlite"))
	if e != nil {
		t.Fatal(e)
	}
	defer legacy.Close()
	if _, e = legacy.Exec(`CREATE TABLE oauthRefreshToken(token TEXT);INSERT INTO oauthRefreshToken VALUES('legacy')`); e != nil {
		t.Fatal(e)
	}
	if other, e := New(g.cfg, nil); e == nil {
		other.Close()
		t.Fatal("silent legacy cutover")
	}
	g.cfg.AllowReconnect = true
	other, e := New(g.cfg, nil)
	if e != nil {
		t.Fatal(e)
	}
	defer other.Close()
	var token string
	if e = legacy.QueryRow("SELECT token FROM oauthRefreshToken").Scan(&token); e != nil || token != "legacy" || other.valid(token) {
		t.Fatal("legacy credential reused or destroyed")
	}
}
func TestConfig(t *testing.T) {
	for k, v := range map[string]string{"MCP_BASE_URL": "https://example.org", "MCP_OAUTH_SECRET": rand.Text() + rand.Text(), "OIDC_CLIENT_ID": "client", "OIDC_CLIENT_SECRET": "secret", "OIDC_ALLOWED_USER": "allowed", "MCP_PORT": "8081"} {
		t.Setenv(k, v)
	}
	cfg, e := Load("../../sesamcp.yaml.example", "test")
	if e != nil || cfg.Allowed[0] != "allowed" {
		t.Fatal(e)
	}
	t.Setenv("OIDC_ALLOWED_USER", "")
	if _, e = Load("../../sesamcp.yaml.example", "test"); e == nil {
		t.Fatal("empty allowlist")
	}
}

func TestAccountBoundary(t *testing.T) {
	g := fixture(t)
	a := grant{Client: "one", Family: "a", Subject: "test", Scope: "openid", Policy: g.policy()}
	var result M
	if e := g.update(func(tx transaction) error { var e error; result, e = g.issue(tx, a); return e }); e != nil {
		t.Fatal(e)
	}
	at := result["access_token"].(string)
	if !g.valid(at) {
		t.Fatal("missing grant")
	}
	g.cfg.Account = "different"
	if g.valid(at) {
		t.Fatal("grant crossed account boundary")
	}
}
