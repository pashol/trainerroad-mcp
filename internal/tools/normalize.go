package tools

import (
	"fmt"
	"github.com/pashol/trainerroad-mcp/internal/tr"
	"regexp"
	"strings"
)

type M = map[string]any

func obj(x any) M      { m, _ := x.(M); return m }
func list(x any) []any { v, _ := x.([]any); return v }
func rows(x any) []M {
	out := []M{}
	for _, v := range list(x) {
		if m := obj(v); m != nil {
			out = append(out, m)
		}
	}
	return out
}
func str(x any) string {
	if x == nil {
		return ""
	}
	if v, ok := x.(float64); ok {
		return fmt.Sprintf("%.0f", v)
	}
	return fmt.Sprint(x)
}
func num(x any) float64 {
	switch n := x.(type) {
	case float64:
		return n
	case int:
		return float64(n)
	}
	return 0
}
func first(values ...any) any {
	for _, v := range values {
		if v != nil && v != "" {
			return v
		}
	}
	return nil
}
func field(m M, k string) any {
	if v, ok := m[k]; ok {
		return v
	}
	return m[strings.ToUpper(k[:1])+k[1:]]
}

var sensitive = regexp.MustCompile(`(?i)token|cookie|secret|password|session|authorization|url|api[_-]?key`)

func clean(v any) any {
	switch x := v.(type) {
	case M:
		y := M{}
		for k, val := range x {
			if !sensitive.MatchString(k) {
				y[k] = clean(val)
			}
		}
		return y
	case []any:
		y := []any{}
		for _, val := range x {
			y = append(y, clean(val))
		}
		return y
	}
	return v
}
func pick(m M, keys string) M {
	out := M{}
	for _, k := range strings.Fields(keys) {
		out[k] = clean(field(m, k))
	}
	return out
}
func optional(m M, keys string) M {
	out := pick(m, keys)
	for k := range out {
		_, a := m[k]
		_, b := m[strings.ToUpper(k[:1])+k[1:]]
		if !a && !b {
			delete(out, k)
		}
	}
	return out
}
func merge(m M, others ...M) M {
	for _, o := range others {
		for k, v := range o {
			m[k] = v
		}
	}
	return m
}
func planned(r M) M {
	return merge(pick(r, "timeOfDay tss workoutId"), optional(r, "actualTss type eventType openType isOpener wasRevealed status groupId adaptationReason recommendationReason created updated"), M{"plannedId": str(r["id"]), "title": first(r["title"], r["name"]), "date": first(tr.Date(r["date"])), "manuallyCompleted": r["manuallyCompleted"] == true})
}
func completed(r M) M {
	return merge(pick(r, "tss plannedTss"), optional(r, "eventType updated type"), M{"activityId": r["id"], "started": first(tr.Date(r["started"])), "isOutside": r["isOutside"] == true, "excludeFromTrainingStress": r["excludeFromTrainingStress"] == true})
}
func event(r M) M {
	return merge(pick(r, "name timeOfDay racePriority"), M{"eventId": str(r["id"]), "date": first(tr.Date(r["date"])), "tss": first(r["tss"], r["activityTss"]), "discipline": r["activityEventType"], "manuallyCompleted": r["manuallyCompleted"] == true})
}
func annotation(r M) M {
	return merge(pick(r, "title typeId duration"), M{"annotationId": str(r["id"]), "date": first(tr.Date(r["date"]))})
}
func transform(v any, f func(M) M) []M {
	out := []M{}
	for _, r := range rows(v) {
		out = append(out, f(r))
	}
	return out
}
