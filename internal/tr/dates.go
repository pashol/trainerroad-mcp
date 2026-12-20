package tr

import (
	"fmt"
	"html"
	"regexp"
	"strings"
	"time"
)

func Today(t time.Time, z *time.Location) string { return t.In(z).Format(time.DateOnly) }
func Date(v any) string {
	s, _ := v.(string)
	if m, ok := v.(map[string]any); ok {
		s = fmt.Sprintf("%v-%02v-%02v", m["year"], m["month"], m["day"])
	}
	if len(s) < 10 {
		return ""
	}
	if _, e := time.Parse(time.DateOnly, s[:10]); e != nil {
		return ""
	}
	return s[:10]
}
func Parts(s string) map[string]any {
	d, e := time.Parse(time.DateOnly, s)
	if e != nil {
		return nil
	}
	return map[string]any{"year": d.Year(), "month": int(d.Month()), "day": d.Day()}
}
func Add(s string, n int) string {
	d, e := time.Parse(time.DateOnly, s)
	if e != nil {
		return ""
	}
	return d.AddDate(0, 0, n).Format(time.DateOnly)
}

var tags = regexp.MustCompile(`<[^>]+>`)

func Strip(s string) string {
	return strings.Join(strings.Fields(html.UnescapeString(tags.ReplaceAllString(s, " "))), " ")
}
