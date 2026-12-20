package tools

import (
	_ "embed"
	"encoding/json"
	"github.com/pashol/trainerroad-mcp/internal/tr"
	"sort"
	"strings"
)

//go:embed predicate.json
var predicate []byte

func workout(r M) M {
	prog := obj(r["progression"])
	out := merge(pick(r, "tss intensityFactor averageFtpPercent profileId profileName kj"), M{"workoutId": first(r["id"], 0), "name": str(first(r["workoutName"], r["name"])), "durationSeconds": first(r["durationInSeconds"], num(r["duration"])*60), "zoneId": first(r["progressionId"], prog["id"], r["zoneId"]), "zoneName": prog["text"], "progressionLevel": first(r["progressionLevel"], r["prescribedLevel"]), "difficultyRating": r["workoutDifficultyRating"], "isOutside": r["isOutside"] == true, "hasInstructions": r["hasInstructions"] == true})
	if n := num(r["intensityFactor"]); n > 1.5 {
		out["intensityFactor"] = n / 100
	}
	for k, v := range map[string]string{"goal": "goalDescription", "description": "workoutDescription"} {
		if s := tr.Strip(str(r[v])); s != "" {
			out[k] = s
		}
	}
	metrics := M{}
	for k, v := range obj(r["metrics"]) {
		if _, ok := v.(float64); ok && !sensitive.MatchString(k) {
			metrics[k] = v
		}
	}
	if len(metrics) > 0 {
		out["metrics"] = metrics
	}
	return out
}
func (q call) summary(id string) (M, error) {
	v, e := q.get("workouts/" + id + "/summary?withDifficultyRating=true")
	if e != nil {
		return nil, e
	}
	return workout(obj(first(v["summary"], v))), nil
}
func (q call) library(name string, a M) (any, error) {
	if name == "get_workout_details" {
		id := str(a["workoutId"])
		d, e := q.get("workoutdetails/" + id)
		if e != nil {
			return nil, e
		}
		w := obj(d["workout"])
		s, e := q.summary(id)
		if e != nil {
			s = workout(obj(w["details"]))
		}
		out := M{"workout": s, "levels": first(w["levels"], []any{}), "athleteLevels": first(w["memberProgressionLevels"], M{})}
		if a["includeIntervals"] == true {
			ivs := []M{}
			out["intervalSource"] = "unavailable"
			for _, r := range rows(w["workoutData"]) {
				out["intervalSource"] = "workoutData ftpPercent series"
				tick := num(r["tick"])
				n := len(ivs)
				if n > 0 && num(ivs[n-1]["toSecond"]) == tick && num(ivs[n-1]["ftpPercent"]) == num(r["ftpPercent"]) {
					ivs[n-1]["toSecond"] = tick + 1
				} else {
					ivs = append(ivs, M{"fromSecond": tick, "toSecond": tick + 1, "ftpPercent": r["ftpPercent"]})
				}
			}
			out["intervals"] = ivs
		}
		return out, nil
	}
	var p M
	if e := json.Unmarshal(predicate, &p); e != nil {
		return nil, e
	}
	limit := max(1, int(num(first(a["limit"], 20))))
	p["pageSize"] = min(limit, 50)
	p["searchText"] = str(a["searchText"])
	p["isDescending"] = a["descending"] == true
	obj(p["workoutTypes"])["outside"] = a["outside"] == true
	key := map[string]string{"duration": "duration", "tss": "tss", "name": "workoutName"}[str(a["sort"])]
	if key == "" {
		key = "progressionLevel"
	}
	p["sortProperty"] = key
	if a["minMinutes"] != nil || a["maxMinutes"] != nil {
		for i, k := range strings.Fields("lessThanFortyFive fortyFive oneHour oneHourFifteen oneHourThirty oneHourFortyFive twoHours twoHoursFifteen twoHoursThirty moreThanTwoHoursThirty") {
			lo, hi := 30+15*i, 30+15*i
			if i == 0 {
				lo, hi = 0, 44
			}
			if i == 9 {
				lo, hi = 151, 1<<30
			}
			obj(p["durations"])[k] = float64(hi) >= num(a["minMinutes"]) && float64(lo) <= num(first(a["maxMinutes"], 1<<30))
		}
	}
	zones := append([]any{}, list(a["zones"])...)
	if a["zone"] != nil {
		zones = append(zones, a["zone"])
	}
	if len(zones) > 0 {
		v, e := q.request("GET", "workouts/workout-profiles-by-zone", nil, nil)
		if e != nil {
			return nil, e
		}
		ids := []any{}
		for _, r := range rows(v) {
			for _, z := range zones {
				if strings.EqualFold(str(z), str(field(r, "name"))) {
					ids = append(ids, field(r, "id"))
					break
				}
			}
		}
		obj(p["progressions"])["progressionIds"] = ids
	}
	items := []M{}
	total, fetched := 0, 0
	for page := 0; page < 10; page++ {
		p["pageNumber"] = page
		v, e := q.request("POST", "workouts", p, map[string]string{"Referer": q.c.Base + "/app/workouts/list"})
		if e != nil {
			return nil, e
		}
		rs := rows(obj(v)["workouts"])
		total = int(num(first(obj(obj(v)["predicate"])["totalCount"], len(rs))))
		fetched += len(rs)
		for _, r := range rs {
			w := workout(r)
			ok := a["outside"] == nil || a["outside"] == w["isOutside"]
			for k, v := range (M{"Level": w["progressionLevel"], "Tss": w["tss"], "Minutes": num(w["durationSeconds"]) / 60}) {
				lo, hi := a["min"+k], a["max"+k]
				if lo != nil && (v == nil || num(v) < num(lo)) || hi != nil && (v == nil || num(v) > num(hi)) {
					ok = false
				}
			}
			if ok {
				items = append(items, w)
			}
		}
		if len(items) >= limit || len(rs) == 0 || total > 0 && fetched >= total {
			break
		}
	}
	if a["sort"] != nil {
		if key == "duration" {
			key = "durationSeconds"
		}
		if key == "workoutName" {
			key = "name"
		}
		sort.SliceStable(items, func(i, j int) bool {
			if a["descending"] == true {
				i, j = j, i
			}
			if key == "name" {
				return str(items[i][key]) < str(items[j][key])
			}
			return num(items[i][key]) < num(items[j][key])
		})
	}
	return M{"totalCount": total, "workouts": items[:min(len(items), limit)]}, nil
}
