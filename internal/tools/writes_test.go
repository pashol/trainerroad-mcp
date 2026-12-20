package tools

import (
	"encoding/json"
	"github.com/pashol/trainerroad-mcp/internal/tr"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestCalendar(t *testing.T) {
	cases := map[string]M{"schedule_workout": {"workoutId": 88, "date": "2026-12-21"}, "reschedule_workout": {"plannedId": "p", "date": "2026-12-21"}, "replace_workout": {"plannedId": "p", "alternateWorkoutId": 88}, "delete_workout": {"plannedId": "p"}, "add_annotation": {"date": "2026-12-21", "type": "time-off", "days": 2}, "add_event": {"date": "2026-12-21", "name": "Race", "durationMinutes": 30, "priority": "A", "discipline": "gravel", "tss": 40}}
	for name, args := range cases {
		t.Run(name, func(t *testing.T) {
			var writes, success atomic.Int32
			var stale, lost atomic.Bool
			var change atomic.Int32
			s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				path := strings.TrimPrefix(r.URL.Path, "/app/api/")
				switch {
				case path == "login/login":
					http.SetCookie(w, &http.Cookie{Name: "SharedTrainerRoadAuth", Value: "test", Path: "/"})
				case path == "member-info":
					w.Write([]byte(`{"memberId":1}`))
				case strings.HasSuffix(path, "ff-progress"):
					w.Write([]byte(`{"pending":true}`))
				case strings.HasPrefix(path, "workouts/"):
					w.Write([]byte(`{"id":88,"name":"Workout"}`))
				case strings.Contains(path, "alternates/"):
					w.Write([]byte(`{"workouts":[{"id":88}]}`))
				case r.Method == "GET":
					if writes.Load() > 0 && name == "delete_workout" {
						w.WriteHeader(404)
						return
					}
					date := "2026-12-20"
					if stale.Load() || writes.Load() > 0 && name != "replace_workout" {
						date = "2026-12-21"
					}
					json.NewEncoder(w).Encode(M{"id": "p", "workout": M{"id": 88, "isOutside": change.Load() == 1}, "date": date, "manuallyCompleted": change.Load() == 2, "timeOfDay": change.Load() == 3})
				default:
					writes.Add(1)
					if lost.Load() {
						w.WriteHeader(503)
						return
					}
					var body M
					json.NewDecoder(r.Body).Decode(&body)
					if name == "reschedule_workout" && (r.Method != "PUT" || !strings.HasSuffix(path, "/move") || num(obj(body["newDate"])["day"]) != 21 || r.Header.Get("TrainerRoad-CorrelationId") == "") {
						t.Error("move", body)
					}
					if name == "add_annotation" && num(body["duration"]) != 172800 {
						t.Error(body)
					}
					w.Write([]byte(`{"plannedActivity":{"id":"p"},"annotation":{"id":"a"}}`))
				}
			}))
			defer s.Close()
			c := tr.New("test", "test", nil)
			c.Base = s.URL
			for _, tool := range WriteTools(c) {
				if tool.Name != name {
					continue
				}
				run := func() (any, error) { return tool.Run(t.Context(), args) }
				p, e := run()
				if e != nil || obj(p)["status"] != "preview" || writes.Load() != 0 {
					t.Fatal(p, e)
				}
				args["confirmToken"] = obj(p)["confirmToken"]
				if name == "delete_workout" || name == "replace_workout" {
					for i := int32(1); i <= 3; i++ {
						change.Store(i)
						if _, e := run(); e == nil || writes.Load() != 0 {
							t.Fatalf("stale confirmation after state change %d", i)
						}
					}
					change.Store(0)
				}
				if name == "reschedule_workout" {
					stale.Store(true)
					if _, e := run(); e == nil || writes.Load() != 0 {
						t.Fatal("stale")
					}
					stale.Store(false)
				}
				if name == "schedule_workout" {
					args["date"] = "2026-12-22"
					if _, e := run(); e == nil || writes.Load() != 0 {
						t.Fatal("changed args")
					}
					args["date"] = "2026-12-21"
				}
				var wg sync.WaitGroup
				for range 5 {
					wg.Go(func() {
						v, e := run()
						if e == nil {
							success.Add(1)
							if obj(v)["verification"] != "verified" || obj(v)["adaptationState"] != "pending" {
								t.Error(v)
							}
						}
					})
				}
				wg.Wait()
				if success.Load() != 1 || writes.Load() != 1 {
					t.Fatal(success.Load(), writes.Load())
				}
				if name == "schedule_workout" {
					delete(args, "confirmToken")
					p, _ := run()
					args["confirmToken"] = obj(p)["confirmToken"]
					lost.Store(true)
					run()
					run()
					if writes.Load() != 2 {
						t.Fatal("replayed lost write")
					}
				}
				return
			}
			t.Fatal("missing handler")
		})
	}
}
func TestExpired(t *testing.T) {
	s := newTokens()
	id, _ := s.issue("x")
	p := s.items[id]
	if d := time.Until(p.expires); d > 10*time.Minute || d < 9*time.Minute {
		t.Fatal(d)
	}
	p.expires = time.Now()
	s.items[id] = p
	if s.consume(id, "x") {
		t.Fatal("expired")
	}
}
