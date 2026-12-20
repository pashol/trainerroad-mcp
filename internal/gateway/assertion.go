package gateway

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"github.com/go-jose/go-jose/v4"
	"github.com/golang-jwt/jwt/v5"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"time"
)

func publicURL(s string) bool {
	u, e := url.Parse(s)
	return e == nil && secure(u) && u.Scheme == "https" && (u.Port() == "" || u.Port() == "443") && u.Path != "" && u.Path != "/"
}

// Resolve once and dial the checked address directly. Client metadata and
// key URLs are supplied by untrusted clients; never follow redirects.
func publicDial(ctx context.Context, network, address string) (net.Conn, error) {
	host, port, e := net.SplitHostPort(address)
	if e != nil {
		return nil, e
	}
	ips, e := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if e != nil {
		return nil, e
	}
	for _, ip := range ips {
		ip = ip.Unmap()
		if !ip.IsGlobalUnicast() || ip.IsPrivate() || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
			continue
		}
		if ip.Is6() && !netip.MustParsePrefix("2000::/3").Contains(ip) {
			continue
		}
		if netip.MustParsePrefix("100.64.0.0/10").Contains(ip) || netip.MustParsePrefix("198.18.0.0/15").Contains(ip) || netip.MustParsePrefix("192.0.0.0/24").Contains(ip) || netip.MustParsePrefix("2002::/16").Contains(ip) {
			continue
		}
		return (&net.Dialer{}).DialContext(ctx, network, net.JoinHostPort(ip.String(), port))
	}
	return nil, errors.New("address not permitted")
}

var remote = &http.Client{Timeout: 6 * time.Second, Transport: &http.Transport{DialContext: publicDial, DisableKeepAlives: true, MaxResponseHeaderBytes: 32768}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func fetch(ctx context.Context, s string, v any) error {
	if !publicURL(s) {
		return errors.New("invalid remote URL")
	}
	r, e := http.NewRequestWithContext(ctx, "GET", s, nil)
	if e != nil {
		return e
	}
	res, e := remote.Do(r)
	if e != nil {
		return e
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return errors.New("metadata unavailable")
	}
	b, e := io.ReadAll(io.LimitReader(res.Body, 262145))
	if e != nil || len(b) > 262144 {
		return errors.New("invalid metadata")
	}
	return json.Unmarshal(b, v)
}
func (g *Gateway) assertion(c client, raw string, keys jose.JSONWebKeySet) bool {
	claims := &jwt.RegisteredClaims{}
	_, e := jwt.ParseWithClaims(raw, claims, func(t *jwt.Token) (any, error) {
		kid, _ := t.Header["kid"].(string)
		for _, k := range keys.Keys {
			if k.IsPublic() && (kid == "" || k.KeyID == kid) && (k.Use == "" || k.Use == "sig") && (k.Algorithm == "" || k.Algorithm == t.Method.Alg()) {
				return k.Key, nil
			}
		}
		return nil, errors.New("unknown key")
	}, jwt.WithValidMethods([]string{"RS256", "PS256", "ES256", "EdDSA"}), jwt.WithIssuer(c.ID), jwt.WithSubject(c.ID), jwt.WithAudience(g.cfg.Base+root+"token", g.cfg.Base+"/api/auth"), jwt.WithLeeway(30*time.Second), jwt.WithExpirationRequired(), jwt.WithIssuedAt())
	if e != nil || claims.ID == "" || !claims.ExpiresAt.After(time.Now()) || claims.ExpiresAt.After(time.Now().Add(15*time.Minute)) {
		return false
	}
	key := "jti:" + c.ID + ":" + claims.ID
	return g.update(func(t transaction) error {
		var used bool
		if e := t.get(key, &used); !errors.Is(e, sql.ErrNoRows) {
			return errors.New("assertion replay")
		}
		return t.put(key, true, 16*time.Minute)
	}) == nil
}
