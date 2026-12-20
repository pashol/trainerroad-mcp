package tools

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/google/uuid"
	"github.com/pashol/trainerroad-mcp/internal/server"
	"github.com/pashol/trainerroad-mcp/internal/tr"
	"math"
	"net/url"
	"strings"
	"sync"
	"time"
)

type mutation struct {
	method, path string
	body, plan   M
	headers      map[string]string
}

const plannedPath = "calendar/plannedactivities/"

func detail(r M) M {
	w := obj(r["workout"])
	if w["id"] == nil {
		w = obj(r["idealWorkout"])
	}
	return M{"plannedId": r["id"], "date": first(tr.Date(r["date"])), "title": first(r["name"], r["title"]), "workoutId": w["id"], "outside": w["isOutside"] == true, "manuallyCompleted": r["manuallyCompleted"] == true, "recommendationReason": r["recommendationReason"], "timeOfDay": r["timeOfDay"]}
}
func (q call) prepare(name string, a M) (mutation, error) {
	var m mutation
	date, id := str(a["date"]), str(a["plannedId"])
	if name != "replace_workout" && name != "delete_workout" && tr.Parts(date) == nil {
		return m, errors.New("invalid date")
	}
	if s := str(a["time"]); s != "" {
		if _, e := time.Parse("15:04", s); e != nil || len(s) != 5 {
			return m, errors.New("invalid time")
		}
	}
	m.method = "POST"
	switch name {
	case "schedule_workout":
		w, e := q.summary(str(a["workoutId"]))
		if e != nil {
			return m, e
		}
		if num(w["workoutId"]) != num(a["workoutId"]) {
			return m, errors.New("workout mismatch")
		}
		typ := 0
		if a["outside"] == true {
			typ = 1
		}
		m.plan = merge(pick(a, "date time workoutId"), pick(w, "durationSeconds tss"), M{"outside": typ == 1, "workoutName": w["name"]})
		m.path = plannedPath + "workout"
		m.body = merge(pick(a, "date time workoutId"), M{"type": typ, "isManualComplete": false, "recommendationReason": nil})
	case "add_annotation":
		kind := str(a["type"])
		typeID := map[string]int{"note": 1, "illness": 2, "sick": 2, "injury": 3, "time-off": 4}[kind]
		days := int(num(first(a["days"], 1)))
		if end := str(a["endDate"]); end != "" {
			to, e := time.Parse(time.DateOnly, end)
			if e != nil {
				return m, e
			}
			from, _ := time.Parse(time.DateOnly, date)
			days = int((to.Unix()-from.Unix())/86400) + 1
		}
		if days < 1 || days > 3650000 || typeID == 0 {
			return m, errors.New("invalid annotation")
		}
		title := str(a["title"])
		if title == "" {
			title = map[string]string{"note": "Note", "illness": "Illness", "sick": "Sick", "injury": "Injury", "time-off": "Time Off"}[kind]
		}
		m.path = "calendar/annotations"
		m.body = M{"date": date, "timeOfDay": nil, "duration": days * 86400, "title": title, "text": str(a["notes"]), "typeId": typeID, "colorId": first(a["colorId"], 2)}
		m.plan = M{"type": kind, "request": merge(M{"endDate": tr.Add(date, days-1)}, m.body)}
	case "add_event":
		disc := num(a["discipline"])
		if s, ok := a["discipline"].(string); ok {
			disc = -1
			for i, k := range strings.Fields("climbing-road-race rolling-road-race time-trial criterium gran-fondo cyclocross sprint-triathlon olympic-triathlon half-triathlon full-triathlon off-road-triathlon xc-olympic xc-marathon short-track gravity enduro gravel") {
				if strings.EqualFold(s, k) {
					disc = float64(i)
				}
			}
		}
		priority := strings.ToUpper(str(a["priority"]))
		rank := map[string]int{"A": 3, "B": 2, "C": 1}[priority]
		if disc < 0 || disc > 16 || math.Trunc(disc) != disc || rank == 0 || num(a["durationMinutes"]) <= 0 || str(a["name"]) == "" || a["tss"] == nil && a["intensity"] == nil {
			return m, errors.New("invalid event; specify discipline, priority, duration and tss or intensity")
		}
		m.path = plannedPath + "event"
		m.body = merge(pick(a, "name date time tss"), M{"customPlanId": nil, "discipline": disc, "duration": num(a["durationMinutes"]) * 60, "notes": str(a["notes"]), "racePriority": rank, "stressEstimateType": 1, "stressEstimateValue": nil, "manuallyCompleted": false})
		if a["tss"] == nil {
			m.body["stressEstimateType"], m.body["stressEstimateValue"] = 2, a["intensity"]
		}
		m.plan = M{"request": m.body, "priority": priority}
		if rank >= 2 {
			m.plan["adaptiveWarning"] = "A/B events can cause TrainerRoad to adapt/reshape the plan around this event. Re-read the calendar afterwards."
		}
	default:
		if id == "" || id == "." || id == ".." || strings.ContainsAny(id, "/\\") {
			return m, errors.New("invalid plannedId")
		}
		m.path = plannedPath + url.PathEscape(id)
		raw, e := q.get(m.path)
		if e != nil {
			return m, e
		}
		d := detail(raw)
		if str(d["plannedId"]) != id {
			return m, errors.New("planned id mismatch")
		}
		m.method = "PUT"
		switch name {
		case "delete_workout":
			m.method = "DELETE"
			m.plan = pick(d, "plannedId title date workoutId")
		case "reschedule_workout":
			if d["workoutId"] == nil || d["date"] == nil {
				return m, errors.New("missing planned workout or date")
			}
			m.path += "/move"
			m.plan = merge(pick(d, "plannedId title workoutId outside manuallyCompleted recommendationReason timeOfDay"), M{"fromDate": d["date"], "toDate": date})
			m.body = M{"oldDate": tr.Parts(str(d["date"])), "newDate": tr.Parts(date)}
			m.headers = map[string]string{"TrainerRoad-CorrelationId": uuid.NewString()}
		case "replace_workout":
			var metrics any
		search:
			for _, cat := range strings.Fields("similar easier harder longer shorter") {
				v, e := q.get(m.path + "/alternates/" + cat)
				if e != nil {
					continue
				}
				for _, r := range rows(v["workouts"]) {
					if num(r["id"]) == num(a["alternateWorkoutId"]) {
						metrics = workout(r)["metrics"]
						break search
					}
				}
			}
			m.path += "/replace-with-alternate"
			m.body = M{"workoutId": a["alternateWorkoutId"], "updateDuration": a["updateDuration"] == true}
			if metrics != nil {
				m.body["metrics"] = metrics
			}
			m.plan = merge(pick(d, "plannedId title date"), M{"currentWorkoutId": d["workoutId"], "alternateWorkoutId": a["alternateWorkoutId"], "updateDuration": a["updateDuration"] == true, "metricsFound": metrics != nil, "metrics": metrics})
		}
		merge(m.plan, pick(d, "outside timeOfDay manuallyCompleted recommendationReason"), optional(raw, "status updated adaptationLocked durationInSeconds"))
	}
	return m, nil
}
func (q call) verify(name string, p, raw M) M {
	unsure := M{"verification": "uncertain", "note": "Re-read the calendar before retrying; writes are not idempotent."}
	id := str(first(p["plannedId"], field(obj(first(raw["plannedActivity"], raw)), "id")))
	if name == "add_annotation" {
		id = str(obj(raw["annotation"])["id"])
		if id != "" {
			return M{"verification": "verified", "annotationId": id}
		}
		return unsure
	}
	if id == "" {
		return unsure
	}
	if name == "add_event" {
		return M{"verification": "verified", "eventId": id}
	}
	unsure["plannedId"] = id
	d, e := q.get(plannedPath + url.PathEscape(id))
	if name == "delete_workout" {
		var api *tr.APIError
		if errors.As(e, &api) && api.Status == 404 {
			return M{"verification": "verified", "plannedId": id, "deleted": true}
		}
		return unsure
	}
	if e != nil {
		return unsure
	}
	x := detail(d)
	if str(x["plannedId"]) != id || str(x["date"]) != str(first(p["toDate"], p["date"])) || num(x["workoutId"]) != num(first(p["alternateWorkoutId"], p["workoutId"])) {
		return unsure
	}
	return merge(pick(x, "plannedId title date workoutId"), M{"verification": "verified"})
}
func WriteTools(c *tr.Client) []server.Tool {
	tokens := newTokens()
	var mu sync.Mutex
	out := []server.Tool{}
	for _, name := range strings.Fields("schedule_workout reschedule_workout replace_workout delete_workout add_event add_annotation") {
		out = append(out, server.Tool{Name: name, Run: func(ctx context.Context, a M) (any, error) {
			mu.Lock()
			defer mu.Unlock()
			q := call{ctx: tr.Bypass(ctx), c: c}
			if _, e := q.member(); e != nil {
				return nil, e
			}
			m, e := q.prepare(name, a)
			if e != nil {
				return nil, e
			}
			key, e := json.Marshal([]any{q.id, name, m.plan})
			if e != nil {
				return nil, e
			}
			if a["confirmToken"] == nil {
				id, e := tokens.issue(string(key))
				return M{"status": "preview", "operation": name, "plan": m.plan, "confirmToken": id, "instructions": "Repeat with the same arguments and confirmToken within 10 minutes. Single use. Re-read calendar before retrying."}, e
			}
			if !tokens.consume(str(a["confirmToken"]), string(key)) {
				return nil, errors.New("stale_confirmation: arguments or calendar changed, token expired or already used; re-read calendar")
			}
			var body any
			if m.body != nil {
				body = m.body
			}
			raw, e := q.request(m.method, m.path, body, m.headers)
			if e != nil {
				return nil, e
			}
			verified := q.verify(name, m.plan, obj(raw))
			adapt := "unknown"
			if ff, e := q.get("calendar/" + q.id + "/ff-progress"); e == nil {
				adapt = state(ff)
			}
			return M{"status": "applied", "operation": name, "plan": m.plan, "verification": verified["verification"], "verificationDetail": verified, "adaptationState": adapt, "response": clean(raw)}, nil
		}})
	}
	return out
}
