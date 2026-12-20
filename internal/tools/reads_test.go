package tools

import (
	"encoding/json"
	"github.com/pashol/trainerroad-mcp/internal/tr"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestSurveyParallelOrder(t *testing.T) {
	var active, peak atomic.Int32
	ready := make(chan struct{})
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/app/api/login/login":
			http.SetCookie(w, &http.Cookie{Name: "SharedTrainerRoadAuth", Value: "test", Path: "/"})
		case "/app/api/member-info":
			w.Write([]byte(`{"memberId":1}`))
		case "/app/api/react-calendar/1/timeline":
			w.Write([]byte(`{"activities":[{"id":1,"started":"2026-02-01"},{"id":2,"started":"2026-02-02"},{"id":3,"started":"2026-02-03"},{"id":4,"started":"2026-02-04"}]}`))
		default:
			n := active.Add(1)
			defer active.Add(-1)
			for m := peak.Load(); m < n; m = peak.Load() {
				if peak.CompareAndSwap(m, n) {
					if n == 3 {
						close(ready)
					}
					break
				}
			}
			select {
			case <-ready:
			case <-time.After(300 * time.Millisecond):
			}
			json.NewEncoder(w).Encode(M{"notes": strings.TrimPrefix(r.URL.Path, "/app/api/activities/")})
		}
	}))
	defer s.Close()
	c := tr.New("test", "test", nil)
	c.Base = s.URL
	v, e := (call{ctx: t.Context(), c: c}).read("get_activity_surveys", M{"start": "2026-02-01", "end": "2026-02-04"})
	if e != nil || peak.Load() != 3 {
		t.Fatal(e, "peak", peak.Load())
	}
	for i, r := range obj(v)["activities"].([]M) {
		if r["notes"] != str(4-i) {
			t.Fatal("order", i)
		}
	}
}

func TestRideReuseAndTimelineEdit(t *testing.T) {
	loads := 0
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/app/api/login/login":
			http.SetCookie(w, &http.Cookie{Name: "SharedTrainerRoadAuth", Value: "test", Path: "/"})
		case "/app/api/member-info":
			w.Write([]byte(`{"memberId":1}`))
		case "/app/api/activities/7":
			loads++
			w.Write([]byte(`{"id":7,"dataPoints":[{"watts":100}]}`))
		default:
			w.Write([]byte(`{"activities":[{"id":7,"updated":"2099-01-01T00:00:00Z"}]}`))
		}
	}))
	defer s.Close()
	cache, e := tr.Open(t.TempDir(), "test", 1<<20)
	if e != nil {
		t.Fatal(e)
	}
	defer cache.Close()
	c := tr.New("test", "test", cache)
	c.Base = s.URL
	q := call{ctx: t.Context(), c: c, id: "1"}
	for range 2 {
		if _, e := q.ride("7"); e != nil {
			t.Fatal(e)
		}
	}
	if loads != 1 {
		t.Fatal("expected one activity fetch", loads)
	}
	if _, e := q.timeline("", ""); e != nil {
		t.Fatal(e)
	}
	if _, e := q.ride("7"); e != nil || loads != 2 {
		t.Fatal("expected fresh activity", e, loads)
	}
}

func TestSearchPagesAndClear(t *testing.T) {
	pages := 0
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/app/api/login/login":
			http.SetCookie(w, &http.Cookie{Name: "SharedTrainerRoadAuth", Value: "test", Path: "/"})
		case "/app/api/member-info":
			w.Write([]byte(`{"memberId":1}`))
		case "/app/api/workouts":
			var p M
			json.NewDecoder(r.Body).Decode(&p)
			if int(num(p["pageNumber"])) != pages {
				t.Error("wrong page")
			}
			pages++
			json.NewEncoder(w).Encode(M{"workouts": []M{{"id": pages, "tss": pages * 10}}, "predicate": M{"totalCount": 2}})
		}
	}))
	defer s.Close()
	cache, e := tr.Open(t.TempDir(), "test", 1<<20)
	if e != nil {
		t.Fatal(e)
	}
	defer cache.Close()
	c := tr.New("test", "test", cache)
	c.Base = s.URL
	q := call{ctx: t.Context(), c: c}
	v, e := q.library("search_workouts", M{"minTss": 15, "limit": 1})
	if e != nil || pages != 2 || len(obj(v)["workouts"].([]M)) != 1 {
		t.Fatal(v, e)
	}
	tokens := newTokens()
	p, e := cacheTool(cache, tokens, "clear_cache", M{"group": "library"})
	if e != nil {
		t.Fatal(e)
	}
	args := M{"group": "calendar", "confirmToken": obj(p)["confirmToken"]}
	if _, e = cacheTool(cache, tokens, "clear_cache", args); e == nil {
		t.Fatal("wrong group")
	}
	args["group"] = "library"
	r, e := cacheTool(cache, tokens, "clear_cache", args)
	if e != nil || obj(r)["removed"] != int64(2) {
		t.Fatal(r, e)
	}
	if _, e = cacheTool(cache, tokens, "clear_cache", args); e == nil {
		t.Fatal("replay")
	}
}

func TestReadParity(t *testing.T) {
	b, e := os.ReadFile("testdata/reads.json")
	if e != nil {
		t.Fatal(e)
	}
	var f struct {
		Endpoints map[string]any
		Cases     map[string]struct {
			Args map[string]any
			Out  any
		}
	}
	if e = json.Unmarshal(b, &f); e != nil {
		t.Fatal(e)
	}
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := strings.TrimPrefix(r.URL.Path, "/app/api/")
		if path == "login/login" {
			http.SetCookie(w, &http.Cookie{Name: "SharedTrainerRoadAuth", Value: "test", Path: "/"})
			return
		}
		v, ok := f.Endpoints[path]
		if !ok {
			t.Error(path)
			w.WriteHeader(404)
			return
		}
		json.NewEncoder(w).Encode(v)
	}))
	defer s.Close()
	c := tr.New("test", "test", nil)
	c.Base = s.URL
	for _, tool := range ReadTools(c, time.UTC) {
		t.Run(tool.Name, func(t *testing.T) {
			tc := f.Cases[tool.Name]
			out, e := tool.Run(t.Context(), tc.Args)
			if e != nil {
				t.Fatal(e)
			}
			got, e := json.Marshal(out)
			if e != nil {
				t.Fatal(e)
			}
			var normalized any
			json.Unmarshal(got, &normalized)
			got, _ = json.Marshal(normalized)
			want, _ := json.Marshal(tc.Out)
			if string(got) != string(want) {
				t.Errorf("got %s want %s", got, want)
			}
		})
		delete(f.Cases, tool.Name)
	}
	if len(f.Cases) != 0 {
		t.Fatal("missing handlers", len(f.Cases))
	}
}
