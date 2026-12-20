package tr

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/pashol/trainerroad-mcp/internal/version"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Client struct {
	Base               string
	Cache              *Cache
	username, password string
	slots              chan struct{}
	mu                 sync.Mutex
	active             *session
	retry              time.Time
}
type session struct {
	http *http.Client
	user string
}
type APIError struct {
	Status        int
	Title, Detail string
}

func (e *APIError) Error() string {
	return fmt.Sprintf("TrainerRoad API error (%d): %s %s", e.Status, e.Title, e.Detail)
}
func New(username, password string, cache *Cache) *Client {
	return &Client{Base: "https://www.trainerroad.com", Cache: cache, username: username, password: password, slots: make(chan struct{}, 3)}
}

const userAgent = "trainerroad-mcp/" + version.Version + " (+https://github.com/pashol/trainerroad-mcp)"

func (c *Client) login(ctx context.Context, expired *session) (*session, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.active != nil && c.active != expired {
		return c.active, nil
	}
	c.active = nil
	jar, _ := cookiejar.New(nil)
	h := &http.Client{Timeout: 30 * time.Second, Jar: jar, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	b, _ := json.Marshal(map[string]string{"username": c.username, "password": c.password, "returnUrl": "/app/career/" + url.PathEscape(c.username)})
	req, e := http.NewRequestWithContext(ctx, "POST", c.Base+"/app/api/login/login", bytes.NewReader(b))
	if e != nil {
		return nil, e
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Origin", c.Base)
	req.Header.Set("Referer", c.Base+"/app/login")
	res, e := h.Do(req)
	if e != nil {
		return nil, e
	}
	res.Body.Close()
	member, e := http.NewRequestWithContext(ctx, "GET", c.Base+"/app/api/member-info", nil)
	if e != nil {
		return nil, e
	}
	ok := false
	for _, v := range jar.Cookies(member.URL) {
		if v.Name == "SharedTrainerRoadAuth" && v.Value != "" {
			ok = true
		}
	}
	if !ok || res.StatusCode >= 400 {
		return nil, &APIError{Status: res.StatusCode, Title: "TrainerRoad login failed"}
	}
	member.Header.Set("Accept", "application/json")
	member.Header.Set("User-Agent", userAgent)
	member.Header.Set("trainerroad-jsonformat", "camel-case")
	s := &session{h, c.username}
	if r, e := h.Do(member); e == nil {
		defer r.Body.Close()
		var m struct{ Username string }
		if r.StatusCode == 200 && json.NewDecoder(io.LimitReader(r.Body, 1<<20)).Decode(&m) == nil && m.Username != "" {
			s.user = m.Username
		}
	}
	c.active = s
	return s, nil
}
func (c *Client) Request(ctx context.Context, method, path string, body any, headers map[string]string) ([]byte, error) {
	var data []byte
	var e error
	if body != nil {
		data, e = json.Marshal(body)
		if e != nil {
			return nil, e
		}
	}
	r, e := http.NewRequestWithContext(ctx, method, path, bytes.NewReader(data))
	if e != nil {
		return nil, e
	}
	if body != nil {
		r.Header.Set("Content-Type", "application/json")
	}
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	return c.Do(ctx, r)
}
func (c *Client) Do(ctx context.Context, req *http.Request) ([]byte, error) {
	if req.URL.IsAbs() || req.URL.Host != "" || !strings.HasPrefix(req.URL.Path, "/") {
		return nil, errors.New("relative TrainerRoad path required")
	}
	read := req.Method == "GET" || req.Method == "POST" && req.URL.Path == "/app/api/workouts"
	if !read {
		defer c.Cache.Clear("")
	}
	var body []byte
	var e error
	if req.Body != nil {
		defer req.Body.Close()
		body, e = io.ReadAll(req.Body)
		if e != nil {
			return nil, e
		}
	}
	s, e := c.login(ctx, nil)
	if e != nil {
		return nil, e
	}
	load := func() ([]byte, error) {
		if read {
			select {
			case c.slots <- struct{}{}:
				defer func() { <-c.slots }()
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}
		refreshed := false
		for attempt := 0; ; {
			if read {
				for {
					c.mu.Lock()
					delay := time.Until(c.retry)
					c.mu.Unlock()
					if delay <= 0 {
						break
					}
					if delay > 30*time.Second {
						return nil, &APIError{Status: 429, Title: "retry later"}
					}
					select {
					case <-ctx.Done():
						return nil, ctx.Err()
					case <-time.After(delay):
					}
				}
			}
			r, e := http.NewRequestWithContext(ctx, req.Method, c.Base+req.URL.RequestURI(), bytes.NewReader(body))
			if e != nil {
				return nil, e
			}
			r.Header.Set("Accept", "application/json")
			r.Header.Set("User-Agent", userAgent)
			r.Header.Set("trainerroad-jsonformat", "camel-case")
			r.Header.Set("x-trainerroad-username", s.user)
			r.Header.Set("Referer", c.Base+"/app/calendar/"+url.PathEscape(s.user))
			r.Header.Set("tr-cache-control", "no-cache")
			if req.Method == "GET" {
				r.Header.Set("tr-cache-control", "use-cache")
			}
			for k, v := range req.Header {
				if len(v) == 0 || v[0] == "" {
					r.Header.Del(k)
				} else {
					r.Header[k] = v
				}
			}
			res, e := s.http.Do(r)
			if e != nil {
				return nil, e
			}
			b, e := io.ReadAll(io.LimitReader(res.Body, (64<<20)+1))
			res.Body.Close()
			if e != nil {
				return nil, e
			}
			if len(b) > 64<<20 {
				return nil, errors.New("response exceeds 64 MiB")
			}
			if res.StatusCode >= 200 && res.StatusCode < 300 {
				if strings.HasSuffix(req.URL.Path, "/timeline") {
					c.Cache.observe(b)
				}
				return b, nil
			}
			if read && !refreshed && (res.StatusCode == 401 || res.StatusCode == 403) {
				refreshed = true
				s, e = c.login(ctx, s)
				if e != nil {
					return nil, e
				}
				continue
			}
			if res.StatusCode == 429 {
				until := time.Now().Add(time.Second << attempt)
				retry := res.Header.Get("Retry-After")
				if n, e := strconv.ParseUint(retry, 10, 31); e == nil {
					until = time.Now().Add(max(time.Second<<attempt, time.Duration(n)*time.Second))
				} else if d, e := http.ParseTime(retry); e == nil && d.After(until) {
					until = d
				}
				c.mu.Lock()
				if until.After(c.retry) {
					c.retry = until
				}
				c.mu.Unlock()
				if read && attempt < 2 {
					attempt++
					continue
				}
			}
			var problem struct{ Title, Detail string }
			json.Unmarshal(b, &problem)
			return nil, &APIError{res.StatusCode, problem.Title, problem.Detail}
		}
	}
	if !read || strings.Contains(req.Header.Get("Accept"), "activity-details") {
		return load()
	}
	group, ttl := policy(req.URL.Path)
	key, _ := json.Marshal([]any{req.Method, req.URL.RequestURI(), req.Header, body})
	return c.Cache.read(ctx, group, string(key), ttl, load)
}
