package server

import (
	"errors"
	"net"
	"os"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"
)

type Config struct {
	Host, Port, Token, Username, Password, CacheDir, Gateway string
	MaxBytes                                                 int64
	Zone                                                     *time.Location
}

func (c Config) Address() string { return net.JoinHostPort(strings.Trim(c.Host, "[]"), c.Port) }
func Load() (Config, error) {
	env := os.Getenv
	c := Config{Host: env("HOST"), Port: env("PORT"), Token: env("MCP_AUTH_TOKEN"), Username: env("TRAINERROAD_USERNAME"), Password: env("TRAINERROAD_PASSWORD"), Gateway: strings.TrimSpace(env("SESAMCP_CONFIG")), CacheDir: strings.TrimSpace(env("TR_CACHE_DIR")), Zone: time.Local}
	if c.Username == "" || c.Password == "" {
		return Config{}, errors.New("TRAINERROAD_USERNAME and TRAINERROAD_PASSWORD required")
	}
	if c.Host == "" {
		c.Host = "127.0.0.1"
	}
	if c.Port == "" {
		c.Port = "3000"
	}
	if n, e := strconv.ParseUint(c.Port, 10, 16); e != nil || n == 0 {
		return Config{}, errors.New("invalid PORT")
	}
	mb := env("TR_CACHE_MAX_MB")
	if mb == "" {
		mb = "1024"
	}
	limit, e := strconv.ParseUint(mb, 10, 33)
	if e != nil || limit == 0 {
		return Config{}, errors.New("invalid TR_CACHE_MAX_MB")
	}
	c.MaxBytes = int64(limit) << 20
	if tz := env("TR_TIMEZONE"); tz != "" {
		c.Zone, e = time.LoadLocation(tz)
		if e != nil {
			return Config{}, errors.New("invalid TR_TIMEZONE")
		}
	}
	if c.Gateway != "" {
		if c.Host != "localhost" && !net.ParseIP(strings.Trim(c.Host, "[]")).IsLoopback() {
			return Config{}, errors.New("integrated gateway requires loopback HOST")
		}
		if c.CacheDir == "" {
			c.CacheDir = "/data/cache"
		}
	}
	return c, nil
}
