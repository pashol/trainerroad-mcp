package gateway

import (
	"errors"
	"go.yaml.in/yaml/v3"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
)

type Config struct {
	AllowReconnect                                                   bool
	Account                                                          string
	Service, OIDCName                                                string
	Base, Dir, Secret, Bearer, Issuer, ClientID, ClientSecret, Claim string
	Allowed, Scopes                                                  []string
	Port                                                             string
}

func Load(path, bearer string) (Config, error) {
	var spec struct {
		ServiceName string `yaml:"service_name"`
		Login       struct {
			OIDC struct {
				Issuer  string
				Name    string
				ID      string   `yaml:"client_id"`
				Secret  string   `yaml:"client_secret"`
				Claim   string   `yaml:"user_claim"`
				Allowed []string `yaml:"allowed_users"`
				Scopes  []string
			}
		}
	}
	b, e := os.ReadFile(path)
	if e != nil {
		return Config{}, e
	}
	if yaml.Unmarshal(b, &spec) != nil {
		return Config{}, errors.New("invalid gateway YAML")
	}
	o := spec.Login.OIDC
	for i, v := range o.Allowed {
		o.Allowed[i] = os.ExpandEnv(v)
	}
	c := Config{Service: spec.ServiceName, OIDCName: o.Name, Base: strings.TrimSuffix(os.Getenv("MCP_BASE_URL"), "/"), Dir: os.Getenv("SESAMCP_DATA"), Secret: os.Getenv("MCP_OAUTH_SECRET"), Bearer: bearer, Issuer: os.ExpandEnv(o.Issuer), ClientID: os.ExpandEnv(o.ID), ClientSecret: os.ExpandEnv(o.Secret), Claim: o.Claim, Allowed: o.Allowed, Scopes: o.Scopes, Port: os.Getenv("MCP_PORT")}
	if c.Service == "" {
		c.Service = "TrainerRoad"
	}
	if c.OIDCName == "" {
		if u, e := url.Parse(c.Issuer); e == nil {
			c.OIDCName = u.Host
		}
	}
	c.AllowReconnect = os.Getenv("TR_OAUTH_MIGRATION") == "reconnect"
	if c.Port == "" {
		c.Port = "8081"
	}
	if c.Dir == "" {
		c.Dir = "/data/oauth"
	}
	if c.Claim == "" {
		c.Claim = "sub"
	}
	if len(c.Scopes) == 0 {
		c.Scopes = []string{"openid", "profile", "email"}
	}
	if port, e := strconv.ParseUint(c.Port, 10, 16); e != nil || port == 0 {
		return Config{}, errors.New("invalid MCP_PORT")
	}
	return c, c.validate()
}
func secure(u *url.URL) bool {
	return u != nil && u.Hostname() != "" && u.User == nil && u.Fragment == "" && (u.Scheme == "https" || u.Scheme == "http" && (net.ParseIP(u.Hostname()).IsLoopback() || u.Hostname() == "localhost"))
}
func (c Config) validate() error {
	base, _ := url.Parse(c.Base)
	issuer, _ := url.Parse(c.Issuer)
	if !secure(base) || base.Path != "" || base.RawQuery != "" || !secure(issuer) || issuer.RawQuery != "" || len(c.Secret) < 32 || strings.TrimSpace(c.Bearer) == "" || c.ClientID == "" || c.ClientSecret == "" || c.Claim == "" || len(c.Allowed) == 0 || c.Dir == "" {
		return errors.New("incomplete or unsafe gateway configuration")
	}
	for _, s := range c.Allowed {
		if strings.TrimSpace(s) == "" || s == "*" {
			return errors.New("invalid OIDC allowlist")
		}
	}
	return nil
}
