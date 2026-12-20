package tr

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"fmt"
	_ "github.com/mattn/go-sqlite3"
	"golang.org/x/sync/singleflight"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

type modeKey struct{}
type surveyKey struct{}

func Survey(ctx context.Context) context.Context { return context.WithValue(ctx, surveyKey{}, true) }

func Refresh(ctx context.Context) context.Context {
	return context.WithValue(ctx, modeKey{}, "refresh")
}
func Bypass(ctx context.Context) context.Context { return context.WithValue(ctx, modeKey{}, "bypass") }

type Cache struct {
	db                                      *sql.DB
	mu                                      sync.Mutex
	owner                                   string
	limit, hits, misses, shared, generation int64
	disabled                                bool
	flight                                  singleflight.Group
}

func hash(s string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(s))) }
func Open(dir, owner string, limit int64) (*Cache, error) {
	if dir == "" {
		return nil, nil
	}
	if e := os.MkdirAll(dir, 0700); e != nil {
		return nil, e
	}
	path := filepath.Join(dir, "trainerroad-go.sqlite")
	f, e := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if e != nil {
		return nil, e
	}
	f.Close()
	db, e := sql.Open("sqlite3", path+"?_busy_timeout=3000&_journal_mode=WAL")
	if e != nil {
		return nil, e
	}
	db.SetMaxOpenConns(1)
	_, e = db.Exec(`CREATE TABLE IF NOT EXISTS entries(k TEXT PRIMARY KEY,owner TEXT,category TEXT,saved INTEGER,expires INTEGER,used INTEGER,data BLOB);CREATE INDEX IF NOT EXISTS lru ON entries(used)`)
	if e != nil {
		db.Close()
		return nil, e
	}
	return &Cache{db: db, owner: hash(owner), limit: limit}, nil
}
func (c *Cache) Close() {
	if c != nil {
		c.db.Close()
	}
}
func (c *Cache) Clear(group string) (int64, error) {
	if c == nil {
		return 0, nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.generation++
	r, e := c.db.Exec("DELETE FROM entries WHERE owner=? AND (?='' OR category=?)", c.owner, group, group)
	if e != nil {
		c.disabled = true
		return 0, e
	}
	return r.RowsAffected()
}
func (c *Cache) Status() (map[string]any, error) {
	if c == nil {
		return map[string]any{"enabled": false}, nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	var n, size, last int64
	e := c.db.QueryRow("SELECT count(*),coalesce(sum(length(data)),0),coalesce(max(saved),0) FROM entries WHERE owner=? AND expires>?", c.owner, time.Now().UnixMilli()).Scan(&n, &size, &last)
	var updated any
	if last > 0 {
		updated = time.UnixMilli(last).UTC().Format(time.RFC3339Nano)
	}
	return map[string]any{"enabled": !c.disabled, "entries": n, "bytes": size, "maxBytes": c.limit, "lastUpdated": updated, "hits": c.hits, "misses": c.misses, "coalesced": c.shared, "hitRate": float64(c.hits) / float64(max(1, c.hits+c.misses))}, e
}

var private = regexp.MustCompile(`(?i)token|password|cookie|authorization|secret|session|api[_-]?key|url$`)

func safe(b []byte) bool {
	var v any
	if json.Unmarshal(b, &v) != nil {
		return false
	}
	var check func(any) bool
	check = func(v any) bool {
		switch x := v.(type) {
		case map[string]any:
			for k, v := range x {
				if private.MatchString(k) || !check(v) {
					return false
				}
			}
		case []any:
			for _, v := range x {
				if !check(v) {
					return false
				}
			}
		case string:
			return !(strings.Contains(x, "://") && strings.Contains(x, "?"))
		}
		return true
	}
	return check(v)
}
func (c *Client) Activity(ctx context.Context, id string, load func() ([]byte, error)) ([]byte, error) {
	if c.Cache == nil {
		return load()
	}
	if _, e := c.login(ctx, nil); e != nil {
		return nil, e
	}
	return c.Cache.read(ctx, "activities", id, 15*time.Minute, load)
}

func (c *Cache) observe(b []byte) {
	if c == nil {
		return
	}
	var tl struct {
		Activities []struct {
			ID      int64
			Updated any
		}
	}
	if json.Unmarshal(b, &tl) != nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, a := range tl.Activities {
		if a.ID <= 0 || a.Updated == nil {
			continue
		}
		k := hash(fmt.Sprintf("%s:activities:%d", c.owner, a.ID))
		var saved int64
		if c.db.QueryRow("SELECT saved FROM entries WHERE k=?", k).Scan(&saved) != nil {
			continue
		}
		d, e := time.Parse(time.RFC3339Nano, fmt.Sprint(a.Updated))
		if e == nil && d.UnixMilli() <= saved {
			continue
		}
		c.generation++
		if _, e = c.db.Exec("DELETE FROM entries WHERE k=?", k); e != nil {
			c.disabled = true
		}
	}
}
func (c *Cache) read(ctx context.Context, group, id string, ttl time.Duration, load func() ([]byte, error)) ([]byte, error) {
	mode := ctx.Value(modeKey{})
	if c == nil || mode == "bypass" {
		return load()
	}
	c.mu.Lock()
	if c.disabled {
		c.mu.Unlock()
		return load()
	}
	k := hash(c.owner + ":" + group + ":" + id)
	gen := c.generation
	if mode != "refresh" {
		var b []byte
		now := time.Now()
		var minSaved int64
		if group == "activities" && ctx.Value(surveyKey{}) == true {
			minSaved = now.Add(-7 * 24 * time.Hour).UnixMilli()
		}
		if c.db.QueryRow("SELECT data FROM entries WHERE k=? AND expires>? AND saved>?", k, now.UnixMilli(), minSaved).Scan(&b) == nil {
			if r, e := gzip.NewReader(bytes.NewReader(b)); e == nil {
				data, e := io.ReadAll(io.LimitReader(r, 64<<20))
				r.Close()
				if e == nil && json.Valid(data) {
					c.hits++
					c.db.Exec("UPDATE entries SET used=? WHERE k=?", time.Now().UnixNano(), k)
					c.mu.Unlock()
					return data, nil
				}
			}
		}
	}
	c.mu.Unlock()
	leader := false
	v, e, _ := c.flight.Do(fmt.Sprint(k, gen, mode), func() (any, error) {
		leader = true
		b, e := load()
		if e != nil {
			return nil, e
		}
		if !safe(b) {
			return b, nil
		}
		var buf bytes.Buffer
		z := gzip.NewWriter(&buf)
		z.Write(b)
		z.Close()
		c.mu.Lock()
		defer c.mu.Unlock()
		c.misses++
		if gen != c.generation || int64(buf.Len()) > c.limit {
			return b, nil
		}
		now := time.Now()
		if group == "activities" {
			var a struct {
				Summary struct{ Date, DateUtc string }
			}
			if json.Unmarshal(b, &a) == nil {
				d := a.Summary.DateUtc
				if d == "" {
					d = a.Summary.Date
				}
				if day, e := time.Parse(time.DateOnly, Date(d)); e == nil && now.Sub(day) > 7*24*time.Hour {
					ttl = 30 * 24 * time.Hour
				}
			}
		}
		_, e = c.db.Exec("INSERT OR REPLACE INTO entries VALUES(?,?,?,?,?,?,?)", k, c.owner, group, now.UnixMilli(), now.Add(ttl).UnixMilli(), now.UnixNano(), buf.Bytes())
		if e == nil {
			_, e = c.db.Exec(`DELETE FROM entries WHERE expires<=? OR k IN (SELECT k FROM (SELECT k,sum(length(data)) OVER (ORDER BY used DESC) total FROM entries) WHERE total>?)`, now.UnixMilli(), c.limit)
		}
		if e != nil {
			c.disabled = true
		}
		return b, nil
	})
	if !leader {
		c.mu.Lock()
		c.shared++
		c.mu.Unlock()
	}
	if e != nil {
		return nil, e
	}
	return v.([]byte), nil
}
func policy(path string) (string, time.Duration) {
	switch {
	case strings.HasSuffix(path, "/member-info"):
		return "profile", time.Hour
	case strings.HasSuffix(path, "/ff-progress"):
		return "adaptations", 2 * time.Minute
	case strings.Contains(path, "/plan-builder/"):
		return "plans", 15 * time.Minute
	case strings.HasSuffix(path, "/new"):
		return "profile", 15 * time.Minute
	case strings.Contains(path, "/workoutdetails/") || strings.HasSuffix(path, "/workout-profiles-by-zone"):
		return "library", 30 * 24 * time.Hour
	case strings.Contains(path, "/workouts"):
		return "library", 15 * time.Minute
	default:
		return "calendar", 5 * time.Minute
	}
}
