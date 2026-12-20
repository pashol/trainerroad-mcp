package tools

import (
	"crypto/rand"
	"errors"
	"github.com/pashol/trainerroad-mcp/internal/tr"
	"sync"
	"time"
)

type preview struct {
	key     string
	expires time.Time
}
type tokens struct {
	mu    sync.Mutex
	items map[string]preview
}

func newTokens() *tokens { return &tokens{items: map[string]preview{}} }
func (t *tokens) issue(key string) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	now := time.Now()
	for k, p := range t.items {
		if !p.expires.After(now) {
			delete(t.items, k)
		}
	}
	if len(t.items) >= 4096 {
		return "", errors.New("too many pending confirmations")
	}
	id := rand.Text()
	t.items[id] = preview{key, now.Add(10 * time.Minute)}
	return id, nil
}
func (t *tokens) consume(id, key string) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	p, ok := t.items[id]
	if !ok || key != p.key {
		return false
	}
	delete(t.items, id)
	return p.expires.After(time.Now())
}
func cacheTool(c *tr.Cache, t *tokens, name string, a M) (any, error) {
	if c == nil || name == "get_cache_status" {
		return c.Status()
	}
	group := str(a["group"])
	label := first(group, "all")
	key := "cache:" + group
	if a["confirmToken"] == nil {
		id, e := t.issue(key)
		return M{"preview": true, "group": label, "confirmToken": id}, e
	}
	if !t.consume(str(a["confirmToken"]), key) {
		return nil, errors.New("invalid or expired cache confirmation")
	}
	n, e := c.Clear(group)
	return M{"removed": n, "group": label}, e
}
