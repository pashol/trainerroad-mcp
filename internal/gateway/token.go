package gateway

import (
	"crypto/rand"
	"crypto/subtle"
	"errors"
	"github.com/go-jose/go-jose/v4"
	"golang.org/x/oauth2"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
)

type grant struct {
	Client, Family, Subject, Scope, Policy string
	Rotated                                int64
}

func (g *Gateway) policy() string {
	return digest(strings.Join([]string{g.cfg.Base, g.cfg.Issuer, g.cfg.ClientID, g.cfg.Claim, g.cfg.Account}, "\x00"))
}
func (g *Gateway) resource(v url.Values) bool {
	return len(v["resource"]) == 0 || len(v["resource"]) == 1 && v.Get("resource") == g.cfg.Base+"/mcp"
}
func (g *Gateway) active(t transaction, a grant) bool {
	var alive bool
	return a.Policy == g.policy() && slices.Contains(g.cfg.Allowed, a.Subject) && t.get("family:"+a.Family, &alive) == nil && alive
}

var invalid = errors.New("invalid grant")

func (g *Gateway) valid(token string) bool {
	return g.update(func(t transaction) error {
		var a grant
		if t.get("access:"+token, &a) != nil || !g.active(t, a) {
			return invalid
		}
		return nil
	}) == nil
}

const lifetime = 30 * 24 * time.Hour

func (g *Gateway) issue(t transaction, a grant) (M, error) {
	at := rand.Text()
	out := M{"access_token": at, "expires_in": 3600, "token_type": "Bearer", "scope": a.Scope}
	if e := t.put("family:"+a.Family, true, lifetime); e != nil {
		return nil, e
	}
	if e := t.put("access:"+at, a, time.Hour); e != nil {
		return nil, e
	}
	if slices.Contains(strings.Fields(a.Scope), "offline_access") {
		rt := rand.Text()
		if e := t.put("refresh:"+rt, a, lifetime); e != nil {
			return nil, e
		}
		out["refresh_token"] = rt
	}
	return out, nil
}
func (g *Gateway) authenticate(r *http.Request) (client, bool) {
	v := r.PostForm
	id, secret := v.Get("client_id"), v.Get("client_secret")
	user, pass, basic := r.BasicAuth()
	if basic {
		if id != "" && id != user || secret != "" {
			return client{}, false
		}
		id, secret = user, pass
	}
	c, ok := g.client(r, id)
	if !ok {
		return c, false
	}
	switch c.Method {
	case "none":
		return c, !basic && secret == "" && v.Get("client_assertion") == ""
	case "client_secret_basic", "client_secret_post":
		return c, basic == (c.Method == "client_secret_basic") && subtle.ConstantTimeCompare([]byte(digest(secret)), []byte(c.Secret)) == 1
	case "private_key_jwt":
		var keys jose.JSONWebKeySet
		return c, !basic && v.Get("client_assertion_type") == "urn:ietf:params:oauth:client-assertion-type:jwt-bearer" && fetch(r.Context(), c.Keys, &keys) == nil && g.assertion(c, v.Get("client_assertion"), keys)
	}
	return c, false
}

var verifier = regexp.MustCompile(`^[A-Za-z0-9._~-]{43,128}$`)

func (g *Gateway) token(w http.ResponseWriter, r *http.Request) {
	if r.ParseForm() != nil || !g.resource(r.PostForm) {
		reject(w, "invalid_request")
		return
	}
	v := r.PostForm
	c, ok := g.authenticate(r)
	if !ok {
		reply(w, 401, M{"error": "invalid_client"})
		return
	}
	revoke := r.URL.Path == root+"revoke"
	var result M
	e := g.update(func(t transaction) error {
		var a grant
		var e error
		if revoke {
			token := v.Get("token")
			if (t.get("refresh:"+token, &a) == nil || t.get("access:"+token, &a) == nil) && a.Client == c.ID {
				return t.del("family:" + a.Family)
			}
			return nil
		}
		switch v.Get("grant_type") {
		case "authorization_code":
			key := "code:" + v.Get("code")
			var f flow
			proof := v.Get("code_verifier")
			if t.get(key, &f) != nil || f.Client != c.ID || f.Redirect != v.Get("redirect_uri") || !slices.Contains(c.Redirects, f.Redirect) || !slices.Contains(g.cfg.Allowed, f.Subject) || !verifier.MatchString(proof) || oauth2.S256ChallengeFromVerifier(proof) != f.Challenge {
				return invalid
			}
			if e = t.del(key); e != nil {
				return e
			}
			result, e = g.issue(t, grant{Client: c.ID, Family: rand.Text(), Subject: f.Subject, Scope: f.Scope, Policy: g.policy()})
			return e
		case "refresh_token":
			key := "refresh:" + v.Get("refresh_token")
			if t.get(key, &a) != nil || a.Client != c.ID || !g.active(t, a) {
				return invalid
			}
			if a.Rotated != 0 {
				if time.Since(time.Unix(0, a.Rotated)) < 30*time.Second && t.get("reuse:"+key, &result) == nil {
					return nil
				}
				return t.del("family:" + a.Family)
			}
			result, e = g.issue(t, a)
			if e != nil {
				return e
			}
			a.Rotated = time.Now().UnixNano()
			if e = t.put(key, a, lifetime); e != nil {
				return e
			}
			return t.put("reuse:"+key, result, 31*time.Second)
		}
		return invalid
	})
	if e != nil || !revoke && result == nil {
		reject(w, "invalid_grant")
		return
	}
	if revoke {
		w.WriteHeader(200)
		return
	}
	reply(w, 200, result)
}
