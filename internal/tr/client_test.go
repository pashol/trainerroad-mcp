package tr

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestSurveyAge(t *testing.T) {
	c, e := Open(t.TempDir(), "test", 1<<20)
	if e != nil {
		t.Fatal(e)
	}
	defer c.Close()
	n := 0
	load := func() ([]byte, error) { n++; return []byte(`{"Summary":{"date":"2020-01-01"}}`), nil }
	read := func(ctx context.Context) {
		t.Helper()
		if _, e := c.read(ctx, "activities", "7", 15*time.Minute, load); e != nil {
			t.Fatal(e)
		}
	}
	read(t.Context())
	if _, e = c.db.Exec("UPDATE entries SET saved=?", time.Now().Add(-8*24*time.Hour).UnixMilli()); e != nil {
		t.Fatal(e)
	}
	read(t.Context())
	if n != 1 {
		t.Fatal("old activity prematurely expired")
	}
	read(Survey(t.Context()))
	if n != 2 {
		t.Fatal("stale survey")
	}
	read(Survey(t.Context()))
	if n != 2 {
		t.Fatal("fresh survey ignored")
	}
}

func TestSession(t *testing.T) {
	var login, read, write atomic.Int32
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.UserAgent(), "trainerroad-mcp/") {
			t.Error("missing application identity")
		}
		switch r.URL.Path {
		case "/app/api/login/login":
			login.Add(1)
			http.SetCookie(w, &http.Cookie{Name: "SharedTrainerRoadAuth", Value: "session", Path: "/"})
			w.Write([]byte(`{"Success":true}`))
			return
		case "/app/api/member-info":
			w.Write([]byte(`{"username":"test","memberId":123}`))
			return
		}
		if r.Header.Get("Cookie") != "SharedTrainerRoadAuth=session" || r.Header.Get("trainerroad-jsonformat") != "camel-case" {
			t.Error("headers")
		}
		if r.Method == "POST" {
			write.Add(1)
			w.WriteHeader(401)
			return
		}
		if read.Add(1) == 1 {
			w.WriteHeader(401)
			return
		}
		w.Write([]byte(`{"ok":true}`))
	}))
	defer s.Close()
	c := New("test", "password", nil)
	c.Base = s.URL
	var wg sync.WaitGroup
	for range 10 {
		wg.Go(func() {
			if _, e := c.Request(t.Context(), "GET", "/data", nil, nil); e != nil {
				t.Error(e)
			}
		})
	}
	wg.Wait()
	if login.Load() != 2 || read.Load() != 11 {
		t.Fatal(login.Load(), read.Load())
	}
	if _, e := c.Request(t.Context(), "POST", "/write", nil, nil); e == nil || write.Load() != 1 {
		t.Fatal("write retry")
	}
}
func TestCache(t *testing.T) {
	d := t.TempDir()
	open := func(owner string) *Cache {
		c, e := Open(d, owner, 1024)
		if e != nil {
			t.Fatal(e)
		}
		return c
	}
	n := 0
	load := func() ([]byte, error) { n++; return []byte(`{"ok":true}`), nil }
	ctx := context.Background()
	c := open("test")
	c.read(ctx, "calendar", "1", time.Minute, load)
	c.Close()
	c = open("test")
	defer c.Close()
	if b, e := c.read(ctx, "calendar", "1", time.Minute, load); e != nil || !bytes.Contains(b, []byte("ok")) || n != 1 {
		t.Fatal(n, e)
	}
	c.read(Refresh(ctx), "calendar", "1", time.Minute, load)
	c.Clear("calendar")
	c.read(ctx, "calendar", "1", time.Minute, load)
	other := open("other")
	defer other.Close()
	other.read(ctx, "calendar", "1", time.Minute, load)
	c.read(ctx, "calendar", "2", -time.Second, load)
	c.read(ctx, "calendar", "2", time.Minute, load)
	if n != 6 {
		t.Fatal(n)
	}
	c.read(ctx, "calendar", "3", time.Minute, func() ([]byte, error) { c.Clear(""); return load() })
	c.read(ctx, "calendar", "3", time.Minute, load)
	if n != 8 {
		t.Fatal("stale entry")
	}
	if safe([]byte(`{"data":{"password":"secret"}}`)) || safe([]byte(`{"url":"https://example.org/?sig=x"}`)) {
		t.Fatal("stored secrets")
	}
}
func TestDates(t *testing.T) {
	z, _ := time.LoadLocation("Europe/Zurich")
	if Today(time.Date(2026, 3, 29, 22, 30, 0, 0, time.UTC), z) != "2026-03-30" || Add("2026-03-29", 1) != "2026-03-30" || Date("2026-02-29") != "" || Date(Parts("2024-02-29")) != "2024-02-29" {
		t.Fatal("dates")
	}
}
