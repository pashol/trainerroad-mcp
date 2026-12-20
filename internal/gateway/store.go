package gateway

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	_ "github.com/mattn/go-sqlite3"
	"os"
	"path/filepath"
	"time"
)

type store struct {
	db   *sql.DB
	seal cipher.AEAD
}

func digest(s string) string { return fmt.Sprintf("%x", sha256.Sum256([]byte(s))) }
func open(cfg Config) (*store, error) {
	if !cfg.AllowReconnect {
		_, e := os.Lstat(filepath.Join(cfg.Dir, "auth.sqlite"))
		if e == nil {
			return nil, errors.New("legacy OAuth store detected; back up data and approve client reconnection before setting TR_OAUTH_MIGRATION=reconnect")
		}
		if !os.IsNotExist(e) {
			return nil, e
		}
	}
	if e := os.MkdirAll(cfg.Dir, 0700); e != nil {
		return nil, e
	}
	file := filepath.Join(cfg.Dir, "gateway.sqlite")
	f, e := os.OpenFile(file, os.O_CREATE|os.O_RDWR, 0600)
	if e != nil {
		return nil, e
	}
	f.Close()
	db, e := sql.Open("sqlite3", file+"?_busy_timeout=5000&_journal_mode=WAL&_txlock=immediate")
	if e != nil {
		return nil, e
	}
	db.SetMaxOpenConns(1)
	if _, e = db.Exec(`CREATE TABLE IF NOT EXISTS grants(k TEXT PRIMARY KEY,expires INTEGER NOT NULL,value BLOB NOT NULL);CREATE INDEX IF NOT EXISTS expiry ON grants(expires)`); e != nil {
		db.Close()
		return nil, e
	}
	key := sha256.Sum256([]byte("trainerroad-gateway-v1:" + cfg.Secret + "\x00" + cfg.Account + "\x00" + cfg.Issuer + "\x00" + cfg.Base))
	block, e := aes.NewCipher(key[:])
	if e != nil {
		db.Close()
		return nil, e
	}
	a, e := cipher.NewGCMWithRandomNonce(block)
	if e != nil {
		db.Close()
		return nil, e
	}
	return &store{db, a}, nil
}

type transaction struct {
	*sql.Tx
	seal cipher.AEAD
}

func (s *store) update(fn func(transaction) error) error {
	tx, e := s.db.Begin()
	if e != nil {
		return e
	}
	defer tx.Rollback()
	if _, e = tx.Exec("DELETE FROM grants WHERE expires<=?", time.Now().Unix()); e != nil {
		return e
	}
	if e = fn(transaction{tx, s.seal}); e != nil {
		return e
	}
	return tx.Commit()
}
func (t transaction) put(key string, x any, ttl time.Duration) error {
	b, e := json.Marshal(x)
	if e != nil {
		return e
	}
	k := digest(key)
	_, e = t.Exec("INSERT OR REPLACE INTO grants VALUES(?,?,?)", k, time.Now().Add(ttl).Unix(), t.seal.Seal(nil, nil, b, []byte(k)))
	return e
}
func (t transaction) get(key string, x any) error {
	k := digest(key)
	var b []byte
	if e := t.QueryRow("SELECT value FROM grants WHERE k=? AND expires>?", k, time.Now().Unix()).Scan(&b); e != nil {
		return e
	}
	b, e := t.seal.Open(nil, nil, b, []byte(k))
	if e != nil {
		return e
	}
	return json.Unmarshal(b, x)
}
func (t transaction) del(key string) error {
	_, e := t.Exec("DELETE FROM grants WHERE k=?", digest(key))
	return e
}
func (s *store) save(key string, x any, ttl time.Duration) error {
	return s.update(func(t transaction) error { return t.put(key, x, ttl) })
}
func (s *store) load(key string, x any, take bool) error {
	return s.update(func(t transaction) error {
		if e := t.get(key, x); e != nil {
			return e
		}
		if take {
			return t.del(key)
		}
		return nil
	})
}
