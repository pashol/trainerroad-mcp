package gateway

import (
	"crypto/rand"
	"encoding/json"
	"golang.org/x/time/rate"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"
)

type M = map[string]any

const root = "/api/auth/oauth2/"

type Gateway struct {
	cfg      Config
	upstream http.Handler
	*store
	limit *rate.Limiter
}

func New(cfg Config, upstream http.Handler) (*Gateway, error) {
	if cfg.Service == "" {
		cfg.Service = "TrainerRoad"
	}
	if cfg.OIDCName == "" {
		if u, e := url.Parse(cfg.Issuer); e == nil {
			cfg.OIDCName = u.Host
		}
	}
	if e := cfg.validate(); e != nil {
		return nil, e
	}
	s, e := open(cfg)
	if e != nil {
		return nil, e
	}
	return &Gateway{cfg, upstream, s, rate.NewLimiter(5, 60)}, nil
}
func (g *Gateway) Close() { g.db.Close() }
func reply(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}
func reject(w http.ResponseWriter, code string) { reply(w, 400, M{"error": code}) }
func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Content-Security-Policy", "default-src 'none'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'")
	base := g.cfg.Base
	endpoint := base + root
	scope := []string{"openid", "offline_access"}
	path := r.URL.Path
	if !strings.HasPrefix(path, "/login/") {
		h.Set("Access-Control-Allow-Origin", "*")
		h.Set("Access-Control-Allow-Headers", "Authorization, Content-Type, MCP-Protocol-Version, MCP-Session-Id")
		h.Set("Access-Control-Expose-Headers", "WWW-Authenticate, MCP-Session-Id")
		h.Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS, DELETE")
		if r.Method == "OPTIONS" {
			w.WriteHeader(204)
			return
		}
	}
	switch path {
	case "/health", "/healthz":
		reply(w, 200, M{"ok": true})
		return
	case "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp":
		reply(w, 200, M{"resource": base + "/mcp", "authorization_servers": []string{base + "/api/auth"}, "bearer_methods_supported": []string{"header"}, "scopes_supported": scope})
		return
	case "/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/api/auth":
		reply(w, 200, M{"issuer": base + "/api/auth", "authorization_endpoint": endpoint + "authorize", "registration_endpoint": endpoint + "register", "token_endpoint": endpoint + "token", "revocation_endpoint": endpoint + "revoke", "client_id_metadata_document_supported": true, "token_endpoint_auth_methods_supported": []string{"none", "private_key_jwt", "client_secret_post", "client_secret_basic"}, "token_endpoint_auth_signing_alg_values_supported": []string{"RS256", "ES256", "EdDSA", "PS256"}, "code_challenge_methods_supported": []string{"S256"}, "response_types_supported": []string{"code"}, "grant_types_supported": []string{"authorization_code", "refresh_token"}, "scopes_supported": scope})
		return
	case "/mcp":
		token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Bearer ")
		if !ok || token == "" || !g.valid(token) {
			h.Set("WWW-Authenticate", `Bearer resource_metadata="`+base+`/.well-known/oauth-protected-resource/mcp"`)
			reply(w, 401, M{"error": "invalid_token"})
			return
		}
		r = r.Clone(r.Context())
		r.Header.Set("Authorization", "Bearer "+g.cfg.Bearer)
		r.Header.Del("Cookie")
		r.Host = "127.0.0.1"
		g.upstream.ServeHTTP(w, r)
		return
	}
	if !g.limit.Allow() {
		http.Error(w, "rate limited", 429)
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 65536)
	switch r.Method + " " + path {
	case "POST " + root + "register":
		g.register(w, r)
	case "GET " + root + "authorize":
		g.authorize(w, r)
	case "POST /login/start":
		g.start(w, r)
	case "GET /login/callback":
		g.callback(w, r)
	case "POST /login/consent":
		g.consent(w, r)
	case "POST " + root + "token", "POST " + root + "revoke":
		g.token(w, r)
	default:
		http.NotFound(w, r)
	}
}

type client struct {
	ID        string   `json:"client_id"`
	Name      string   `json:"client_name"`
	Redirects []string `json:"redirect_uris"`
	Method    string   `json:"token_endpoint_auth_method"`
	Keys      string   `json:"jwks_uri,omitempty"`
	Secret    string   `json:"-"`
}

// redirectAllowed matches a redirect_uri against the registered values.
// Native loopback clients register without a port (their callback server
// picks a random one), so for loopback targets the port is ignored, as
// RFC 8252 and the MCP authorization spec prescribe. Everything else must
// match exactly.
func redirectAllowed(registered []string, target string) bool {
	if slices.Contains(registered, target) {
		return true
	}
	t, e := url.Parse(target)
	if e != nil || t.Scheme != "http" || !loopbackHost(t.Hostname()) {
		return false
	}
	for _, s := range registered {
		u, e := url.Parse(s)
		if e == nil && u.Scheme == "http" && loopbackHost(u.Hostname()) && u.Path == t.Path {
			return true
		}
	}
	return false
}

func loopbackHost(h string) bool {
	return h == "localhost" || net.ParseIP(h).IsLoopback()
}

func (c client) check() bool {
	if !slices.Contains([]string{"none", "private_key_jwt", "client_secret_post", "client_secret_basic"}, c.Method) || len(c.Redirects) == 0 || len(c.Redirects) > 20 {
		return false
	}
	for _, s := range c.Redirects {
		u, e := url.Parse(s)
		if e != nil || !secure(u) {
			return false
		}
	}
	return c.Method != "private_key_jwt" || publicURL(c.Keys)
}
func (g *Gateway) register(w http.ResponseWriter, r *http.Request) {
	var c client
	if json.NewDecoder(r.Body).Decode(&c) != nil {
		reject(w, "invalid_client_metadata")
		return
	}
	if c.Method == "" {
		c.Method = "none"
	}
	if !c.check() {
		reject(w, "invalid_client_metadata")
		return
	}
	c.ID = rand.Text()
	out := M{"client_id": c.ID, "redirect_uris": c.Redirects, "token_endpoint_auth_method": c.Method, "grant_types": []string{"authorization_code", "refresh_token"}, "response_types": []string{"code"}}
	if strings.HasPrefix(c.Method, "client_secret") {
		secret := rand.Text()
		out["client_secret"] = secret
		c.Secret = digest(secret)
	}
	if g.save("client:"+c.ID, struct {
		Client client
		Hash   string
	}{c, c.Secret}, 365*24*time.Hour) != nil {
		http.Error(w, "storage unavailable", 503)
		return
	}
	reply(w, 201, out)
}
func (g *Gateway) client(r *http.Request, id string) (client, bool) {
	var reg struct {
		Client client
		Hash   string
	}
	if id == "" || len(id) > 2048 {
		return client{}, false
	}
	if g.load("client:"+id, &reg, false) == nil {
		reg.Client.Secret = reg.Hash
		return reg.Client, true
	}
	var c client
	if !publicURL(id) || fetch(r.Context(), id, &c) != nil || c.ID != id {
		return c, false
	}
	if c.Method == "" {
		c.Method = "none"
	}
	if !c.check() || strings.HasPrefix(c.Method, "client_secret") {
		return c, false
	}
	return c, true
}
