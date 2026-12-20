package main

import (
	"context"
	"errors"
	"github.com/pashol/trainerroad-mcp/internal/gateway"
	"github.com/pashol/trainerroad-mcp/internal/server"
	"github.com/pashol/trainerroad-mcp/internal/tools"
	"github.com/pashol/trainerroad-mcp/internal/tr"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

func main() {
	if e := run(); e != nil {
		log.Fatal(e)
	}
}
func run() error {
	cfg, e := server.Load()
	if e != nil {
		return e
	}
	cache, e := tr.Open(cfg.CacheDir, cfg.Username, cfg.MaxBytes)
	if e != nil {
		return e
	}
	defer cache.Close()
	c := tr.New(cfg.Username, cfg.Password, cache)
	toolsList := append(tools.ReadTools(c, cfg.Zone), tools.WriteTools(c)...)
	if len(toolsList) != 25 {
		return errors.New("incomplete tool registration")
	}
	h, e := server.New(cfg, toolsList)
	if e != nil {
		return e
	}
	addr := cfg.Address()
	if cfg.Gateway != "" {
		gc, e := gateway.Load(cfg.Gateway, cfg.Token)
		if e != nil {
			return e
		}
		gc.Account = cfg.Username
		g, e := gateway.New(gc, h)
		if e != nil {
			return e
		}
		defer g.Close()
		addr = ":" + gc.Port
		h = g
	}
	// Expire partial proxy preconnections before the graceful shutdown deadline.
	s := &http.Server{Addr: addr, Handler: h, ReadHeaderTimeout: 3 * time.Second, ReadTimeout: 30 * time.Second, IdleTimeout: 90 * time.Second, MaxHeaderBytes: 32768}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	done := make(chan error, 1)
	go func() { done <- s.ListenAndServe() }()
	select {
	case e := <-done:
		return e
	case <-ctx.Done():
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return s.Shutdown(shutdown)
	}
}
