package tools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/pashol/trainerroad-mcp/internal/server"
	"github.com/pashol/trainerroad-mcp/internal/tr"
	"golang.org/x/sync/errgroup"
	"sort"
	"strconv"
	"strings"
	"time"
)

type call struct {
	ctx   context.Context
	c     *tr.Client
	id    string
	today string
}

func (q call) request(method, path string, body any, h map[string]string) (any, error) {
	b, e := q.c.Request(q.ctx, method, "/app/api/"+path, body, h)
	if e != nil {
		return nil, e
	}
	var out any
	if len(b) > 0 {
		e = json.Unmarshal(b, &out)
	}
	return out, e
}
func (q call) get(path string) (M, error) {
	x, e := q.request("GET", path, nil, nil)
	if e == nil && obj(x) == nil {
		e = errors.New("expected upstream object")
	}
	return obj(x), e
}
func (q *call) member() (M, error) {
	m, e := q.get("member-info")
	if e != nil {
		return nil, e
	}
	q.id = str(field(m, "memberId"))
	if id, e := strconv.ParseUint(q.id, 10, 64); e != nil || id == 0 {
		return nil, errors.New("invalid member id")
	}
	return m, nil
}
func (q call) timeline(start, end string) (M, error) {
	path := "react-calendar/" + q.id + "/timeline"
	if start != "" || end != "" {
		if tr.Parts(start) == nil || tr.Parts(end) == nil || start > end {
			return nil, errors.New("invalid date window")
		}
		if start == end {
			end = tr.Add(end, 1)
		}
		path += "?start=" + start + "&end=" + end
	}
	return q.get(path)
}
func ReadTools(c *tr.Client, z *time.Location) []server.Tool {
	out := []server.Tool{}
	tokens := newTokens()
	for _, name := range strings.Fields("get_cache_status clear_cache get_profile get_ftp get_calendar get_activities get_upcoming_workouts get_training_plan get_training_summary get_progression_levels get_adaptations get_activity_details get_activity_streams get_activity_intervals get_recovery_status get_training_approach_history get_activity_surveys search_workouts get_workout_details") {
		out = append(out, server.Tool{Name: name, Run: func(ctx context.Context, a M) (any, error) {
			if a["forceRefresh"] == true {
				ctx = tr.Refresh(ctx)
			}
			q := call{ctx: ctx, c: c, today: tr.Today(time.Now(), z)}
			switch name {
			case "clear_cache", "get_cache_status":
				return cacheTool(c.Cache, tokens, name, a)
			case "get_activity_details", "get_activity_streams", "get_activity_intervals":
				return q.activity(name, a)
			case "search_workouts", "get_workout_details":
				return q.library(name, a)
			}
			return q.read(name, a)
		}})
	}
	return out
}
func (q call) read(name string, a M) (any, error) {
	m, e := q.member()
	if e != nil {
		return nil, e
	}
	start, end := str(a["start"]), str(a["end"])
	switch name {
	case "get_profile", "get_ftp":
		career, e := q.get("career/" + q.id + "/new")
		if e != nil {
			return nil, e
		}
		if name == "get_profile" {
			return merge(pick(m, "username memberId firstName units locale"), pick(career, "hasCurrentCustomPlan hasNextPlannedActivity upcomingEventCount"), optional(career, "weightSource hasHealthConnected hasUpcomingMilestone hasRecentActivity futurePlanCount"), M{"ftp": first(career["ftp"], field(m, "ftp")), "weightKg": first(career["weightKg"], field(m, "weightKg")), "timezone": field(m, "tzdbIdentifier")}), nil
		}
		out := pick(career, "ftp weightKg")
		if a["includeHistory"] == true {
			tl, e := q.timeline("", "")
			if e != nil {
				return nil, e
			}
			out["history"] = history(tl["fitnessThresholds"], "value", "", "")
		}
		return out, nil
	case "get_training_plan":
		out := M{"currentPlan": nil}
		latest := ""
		for _, path := range []string{"all-user-plans", "plan-phases"} {
			v, e := q.request("GET", "plan-builder/"+q.id+"/"+path, nil, nil)
			if e != nil {
				return nil, e
			}
			key := "phases"
			if path == "all-user-plans" {
				key = "plans"
			}
			out[key] = transform(v, func(r M) M {
				s, d := tr.Date(r["start"]), tr.Date(r["end"])
				p := M{"name": r["name"], "start": first(s), "end": first(d)}
				if key == "plans" {
					p["id"] = str(r["id"])
					merge(p, pick(r, "discipline volume isAdHoc"))
					if latest < s && s <= q.today && q.today <= d {
						latest = s
						out["currentPlan"] = p
					}
				}
				return p
			})
		}
		return out, nil
	case "get_progression_levels":
		levels, e := q.get("career/" + q.id + "/levels")
		if e != nil {
			return nil, e
		}
		profiles, e := q.request("GET", "workouts/workout-profiles-by-zone", nil, nil)
		if e != nil {
			return nil, e
		}
		names := map[int]any{16: "Tempo", 33: "Endurance", 41: "Sprint", 79: "Anaerobic", 83: "Threshold", 84: "SweetSpot", 85: "VO2Max"}
		for _, r := range rows(profiles) {
			names[int(num(field(r, "id")))] = field(r, "name")
		}
		items := []M{}
		for k, v := range obj(field(levels, "levels")) {
			id, e := strconv.Atoi(k)
			if e == nil {
				items = append(items, merge(pick(obj(v), "recent predicted"), M{"zoneId": id, "zoneName": names[id]}))
			}
		}
		sort.Slice(items, func(i, j int) bool { return num(items[i]["zoneId"]) < num(items[j]["zoneId"]) })
		return M{"levels": items, "timestamp": field(levels, "timestamp")}, nil
	case "get_adaptations":
		ff, e := q.get("calendar/" + q.id + "/ff-progress")
		if e != nil {
			return nil, e
		}
		out := pick(ff, "pending failed failureReason isActive")
		out["state"] = state(ff)
		if start != "" && end != "" {
			tl, e := q.timeline(start, end)
			if e != nil {
				return nil, e
			}
			out["pendingAiFtpChange"] = clean(tl["pendingAiFtpChange"])
		}
		return out, nil
	case "get_calendar":
		start = str(first(start, tr.Add(q.today, -7)))
		end = str(first(end, tr.Add(q.today, 30)))
	case "get_upcoming_workouts":
		start = str(first(a["from"], q.today))
		end = tr.Add(start, int(num(first(a["days"], 14))))
	}
	tl, e := q.timeline(start, end)
	if e != nil {
		return nil, e
	}
	out := M{"start": start, "end": end}
	p := transform(tl["plannedActivities"], planned)
	done := transform(tl["activities"], completed)
	switch name {
	case "get_calendar":
		return merge(out, M{"planned": p, "completed": done, "events": transform(tl["events"], event), "annotations": transform(tl["annotations"], annotation)}), nil
	case "get_upcoming_workouts":
		ws := []M{}
		for _, r := range p {
			if str(r["date"]) >= start {
				ws = append(ws, r)
			}
		}
		byDate(ws)
		return M{"from": start, "days": first(a["days"], 14), "end": end, "count": len(ws), "workouts": ws}, nil
	case "get_recovery_status":
		statuses := history(tl["rlGlStatuses"], "color source debugValues", start, end)
		for _, r := range statuses {
			r["day"], r["recommendation"] = nil, nil
			switch num(r["color"]) {
			case 1:
				r["day"], r["recommendation"] = "Yellow Day", "Recovery Recommended"
			case 2:
				r["day"], r["recommendation"] = "Red Day", "Rest Recommended"
			}
		}
		return merge(out, M{"statuses": statuses, "count": len(statuses)}), nil
	case "get_training_approach_history":
		changes := history(tl["trainingApproachChanges"], "id customPlanId approach setting adaptationSettings customAggressiveness customApproach", start, end)
		return merge(out, M{"changes": changes, "count": len(changes)}), nil
	case "get_training_summary":
		sum := func(rs []M) float64 {
			total := 0.
			for _, r := range rs {
				total += num(r["tss"])
			}
			return total
		}
		var ftp any
		for _, r := range history(tl["fitnessThresholds"], "value", "", end) {
			if _, ok := r["value"].(float64); ok {
				ftp = r["value"]
			}
		}
		return merge(out, M{"completedCount": len(done), "completedTss": sum(done), "plannedCount": len(p), "plannedTss": sum(p), "eventCount": len(rows(tl["events"])), "annotationCount": len(rows(tl["annotations"])), "ftpAtEnd": ftp}), nil
	case "get_activities", "get_activity_surveys":
		arr := []M{}
		for _, r := range done {
			d := str(r["started"])
			if start <= d && d <= end {
				arr = append(arr, r)
			}
		}
		sort.SliceStable(arr, func(i, j int) bool { return str(arr[i]["started"]) > str(arr[j]["started"]) })
		full := name == "get_activity_surveys"
		detail := full || a["includeRpe"] == true
		def := 50
		if detail {
			def = 20
		}
		limit, offset := int(num(first(a["limit"], def))), 0
		if limit < 1 || detail && limit > 100 {
			return nil, errors.New("invalid limit")
		}
		if full {
			offset = int(num(a["offset"]))
			if offset < 0 {
				return nil, errors.New("invalid offset")
			}
			out["offset"] = offset
			out["hasMore"] = offset < len(arr)-limit
		}
		offset = min(offset, len(arr))
		arr = arr[offset : offset+min(limit, len(arr)-offset)]
		if detail {
			q.ctx = tr.Survey(q.ctx)
			var group errgroup.Group
			group.SetLimit(3)
			for _, r := range arr {
				group.Go(func() error {
					if e := q.ctx.Err(); e != nil {
						return e
					}
					ride, e := q.ride(str(r["activityId"]))
					sv := survey(ride.Summary)
					if e != nil {
						sv["status"] = "unavailable"
					}
					if full {
						merge(r, pick(ride.Summary, "notes isCutShort"))
						r["survey"] = sv
					} else {
						r["rpe"], r["surveyStatus"] = sv["rpe"], sv["status"]
					}
					return nil
				})
			}
			if e := group.Wait(); e != nil {
				return nil, e
			}
		}
		return merge(out, M{"count": len(arr), "activities": arr}), nil
	}
	return nil, fmt.Errorf("unknown tool %s", name)
}
func state(ff M) string {
	if ff["failed"] == true {
		return "failed"
	}
	if ff["pending"] == true {
		return "pending"
	}
	return "settled"
}
func byDate(rs []M) {
	sort.SliceStable(rs, func(i, j int) bool { return str(rs[i]["date"]) < str(rs[j]["date"]) })
}
func history(v any, keys, start, end string) []M {
	out := []M{}
	for _, r := range rows(v) {
		d := tr.Date(r["date"])
		if d != "" && d >= start && (end == "" || d <= end) {
			out = append(out, merge(optional(r, keys), M{"date": d}))
		}
	}
	byDate(out)
	return out
}
