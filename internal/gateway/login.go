package gateway

import (
	"context"
	"crypto/rand"
	"fmt"
	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
	"html"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
)

type flow struct {
	Client, Name, Redirect, State, Challenge, Scope, Verifier, Nonce, Browser, Subject string
}

func clientName(c client) string {
	if c.Name != "" {
		return c.Name
	}
	if u, e := url.Parse(c.ID); e == nil && u.Host != "" {
		return u.Host
	}
	return "An MCP client"
}

func redirectHost(s string) string {
	if u, e := url.Parse(s); e == nil {
		return u.Host
	}
	return s
}

const cookieName = "__Host-tr-login"

var challenge = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

func (g *Gateway) provider(ctx context.Context) (*oidc.Provider, oauth2.Config, error) {
	p, e := oidc.NewProvider(ctx, g.cfg.Issuer)
	if e != nil {
		return nil, oauth2.Config{}, e
	}
	return p, oauth2.Config{ClientID: g.cfg.ClientID, ClientSecret: g.cfg.ClientSecret, Endpoint: p.Endpoint(), Scopes: g.cfg.Scopes, RedirectURL: g.cfg.Base + "/login/callback"}, nil
}
func (g *Gateway) authorize(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	c, ok := g.client(r, q.Get("client_id"))
	target := q.Get("redirect_uri")
	if !ok || !redirectAllowed(c.Redirects, target) || q.Get("response_type") != "code" || q.Get("code_challenge_method") != "S256" || !challenge.MatchString(q.Get("code_challenge")) || !g.resource(q) {
		reject(w, "invalid_request")
		return
	}
	scope := q.Get("scope")
	if scope == "" {
		scope = "openid offline_access"
	}
	for _, s := range strings.Fields(scope) {
		if s != "openid" && s != "offline_access" {
			reject(w, "invalid_scope")
			return
		}
	}
	state, browser := rand.Text(), rand.Text()
	f := flow{Client: c.ID, Name: clientName(c), Redirect: target, Challenge: q.Get("code_challenge"), State: q.Get("state"), Scope: scope, Verifier: oauth2.GenerateVerifier(), Nonce: rand.Text(), Browser: digest(browser)}
	if g.save("login:"+state, f, 10*time.Minute) != nil {
		http.Error(w, "storage unavailable", 503)
		return
	}
	http.SetCookie(w, &http.Cookie{Name: cookieName, Value: browser, Secure: true, HttpOnly: true, Path: "/", SameSite: http.SameSiteLaxMode, MaxAge: 900})
	inner := fmt.Sprintf(`<p class="consent"><b>%s</b> wants access to your %s. After login you will be sent to <b class="host">%s</b>. <span class="warn">Only continue if you started this.</span></p><form method="post" action="/login/start"><input type="hidden" name="id" value="%s"><button name="way" value="oidc">%sContinue with %s</button></form>`,
		html.EscapeString(f.Name), html.EscapeString(g.cfg.Service), html.EscapeString(redirectHost(target)), state, icon("log-in"), html.EscapeString(g.cfg.OIDCName))
	g.page(w, "Sign in", inner)
}
func (g *Gateway) take(r *http.Request, key string) (flow, bool) {
	var f flow
	cookie, e := r.Cookie(cookieName)
	if e != nil || g.load(key, &f, true) != nil || digest(cookie.Value) != f.Browser {
		return f, false
	}
	return f, true
}

// page renders the shared SesaMCP-style card used by the sign-in and consent
// pages. The header overrides mirror SesaMCP's page headers: framing denied,
// nothing cached, inline style allowed, and a same-origin referrer policy so
// the form POST carries this origin instead of Origin: null.
func (g *Gateway) page(w http.ResponseWriter, eyebrow, inner string) {
	h := w.Header()
	h.Set("Content-Type", "text/html; charset=utf-8")
	h.Set("X-Frame-Options", "DENY")
	h.Set("Referrer-Policy", "strict-origin")
	h.Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
	fmt.Fprintf(w, `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>%s login</title><style>%s</style></head><body><main class="card"><p class="eyebrow">%s</p><h1>%s</h1>%s</main></body></html>`,
		html.EscapeString(g.cfg.Service), pageStyle, html.EscapeString(eyebrow), html.EscapeString(g.cfg.Service), inner)
}

func (g *Gateway) start(w http.ResponseWriter, r *http.Request) {
	if origin := r.Header.Get("Origin"); origin != "" && origin != "null" && origin != g.cfg.Base {
		http.Error(w, "denied", 403)
		return
	}
	var f flow
	cookie, e := r.Cookie(cookieName)
	if e != nil || g.load("login:"+r.PostFormValue("id"), &f, false) != nil || digest(cookie.Value) != f.Browser {
		reject(w, "invalid_request")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	_, config, e := g.provider(ctx)
	if e != nil {
		http.Error(w, "identity provider unavailable", 502)
		return
	}
	http.Redirect(w, r, config.AuthCodeURL(r.PostFormValue("id"), oidc.Nonce(f.Nonce), oauth2.S256ChallengeOption(f.Verifier)), 302)
}

func (g *Gateway) callback(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	f, ok := g.take(r, "login:"+q.Get("state"))
	if !ok || q.Get("code") == "" {
		reject(w, "invalid_request")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	p, config, e := g.provider(ctx)
	if e != nil {
		http.Error(w, "identity provider unavailable", 502)
		return
	}
	deny := func() { http.Error(w, "access denied", 403) }
	tok, e := config.Exchange(ctx, q.Get("code"), oauth2.VerifierOption(f.Verifier))
	if e != nil {
		deny()
		return
	}
	raw, _ := tok.Extra("id_token").(string)
	id, e := p.Verifier(&oidc.Config{ClientID: g.cfg.ClientID}).Verify(ctx, raw)
	if e != nil || id.Subject == "" || id.Nonce != f.Nonce {
		deny()
		return
	}
	var claims M
	if id.Claims(&claims) != nil {
		deny()
		return
	}
	if claims[g.cfg.Claim] == nil {
		info, e := p.UserInfo(ctx, oauth2.StaticTokenSource(tok))
		if e != nil || info.Subject != id.Subject || info.Claims(&claims) != nil {
			deny()
			return
		}
	}
	who, ok := claims[g.cfg.Claim].(string)
	if !ok || !slices.Contains(g.cfg.Allowed, who) || g.cfg.Claim == "email" && claims["email_verified"] != true {
		deny()
		return
	}
	f.Subject = who
	f.Nonce = ""
	f.Verifier = ""
	key := rand.Text()
	if g.save("consent:"+key, f, 5*time.Minute) != nil {
		http.Error(w, "storage unavailable", 503)
		return
	}
	name := f.Name
	if name == "" {
		name = "An MCP client"
	}
	inner := fmt.Sprintf(`<p class="consent"><b>%s</b> wants access to your %s. You will be sent to <b class="host">%s</b>. <span class="warn">Only continue if you started this.</span></p><p class="consent">This client can read personal training data and change your calendar. Only allow clients you trust. Close this page to deny access.</p><form method="post" action="/login/consent"><input type="hidden" name="consent" value="%s"><button>%sAllow access</button></form>`,
		html.EscapeString(name), html.EscapeString(g.cfg.Service), html.EscapeString(redirectHost(f.Redirect)), key, icon("shield-check"))
	g.page(w, "Sign in", inner)
}
func (g *Gateway) consent(w http.ResponseWriter, r *http.Request) {
	// Origin is defence in depth only: the single-use consent token and the
	// SameSite cookie bind this POST to the authenticated browser session.
	// Browsers behind strict referrer policies send Origin: null.
	if origin := r.Header.Get("Origin"); origin != "" && origin != "null" && origin != g.cfg.Base {
		http.Error(w, "denied", 403)
		return
	}
	f, ok := g.take(r, "consent:"+r.PostFormValue("consent"))
	if !ok {
		reject(w, "invalid_request")
		return
	}
	code := rand.Text()
	if g.save("code:"+code, f, time.Minute) != nil {
		http.Error(w, "storage unavailable", 503)
		return
	}
	u, e := url.Parse(f.Redirect)
	if e != nil || !secure(u) {
		reject(w, "invalid_redirect_uri")
		return
	}
	q := u.Query()
	q.Set("code", code)
	q.Set("state", f.State)
	q.Set("iss", g.cfg.Base+"/api/auth")
	u.RawQuery = q.Encode()
	http.Redirect(w, r, u.String(), 303)
}
