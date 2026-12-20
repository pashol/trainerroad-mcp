package tools

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"math"
	"strings"
	"time"
)

type ride struct {
	Summary M
	Points  []M
	Pause   any
}

var badChart = errors.New("invalid or truncated activity chart")

func decode(b []byte) (ride, error) {
	var a ride
	if len(b) < 8 {
		return a, badChart
	}
	le := binary.LittleEndian
	if string(b[:4]) != "TRAD" {
		if e := json.Unmarshal(b, &a.Summary); e != nil || a.Summary == nil {
			return a, badChart
		}
		a.Pause = field(a.Summary, "endingPause")
		rs := rows(field(a.Summary, "dataPoints"))
		if cols := obj(a.Summary["columns"]); cols != nil {
			n := len(list(cols["tick"]))
			if n == 0 {
				n = len(list(cols["time"]))
			}
			if n == 0 {
				n = len(list(cols["watts"]))
			}
			if n > 250000 {
				return a, badChart
			}
			rs = make([]M, n)
			for i := range rs {
				rs[i] = M{}
				for k, v := range cols {
					if s := list(v); i < len(s) {
						rs[i][k] = s[i]
					}
				}
			}
		}
		for i, r := range rs {
			p := optional(r, "tick recordedSecond timeMs watts heartRate cadence fractionalCadence workout target speed elevationInMeters latitude longitude grade distance status isHeartRateFilled isUnriddenPlanFill")
			p["tick"] = first(p["tick"], i)
			p["recordedSecond"] = first(p["recordedSecond"], p["tick"])
			p["status"] = first(p["status"], 0)
			for _, k := range []string{"isHeartRateFilled", "isUnriddenPlanFill"} {
				p[k] = p[k] == true
			}
			p["timeMs"] = first(p["timeMs"], field(r, "time"))
			if s, ok := p["timeMs"].(string); ok {
				p["timeMs"] = nil
				if d, e := time.Parse(time.RFC3339Nano, s); e == nil {
					p["timeMs"] = d.UnixMilli()
				}
			}
			a.Points = append(a.Points, p)
		}
		return a, nil
	}
	start := 8 + int(le.Uint32(b[4:]))
	if start+32 > len(b) || json.Unmarshal(b[8:start], &a.Summary) != nil || a.Summary == nil {
		return a, badChart
	}
	h := b[start:]
	version, flags, n, mask := le.Uint16(h[4:]), le.Uint16(h[6:]), int(le.Uint32(h[8:])), le.Uint32(h[12:])
	if string(h[:4]) != "TRCD" || version < 1 || version > 2 || flags > 15 || n > 250000 || mask >= 1<<(16+version) {
		return a, badChart
	}
	if flags&1 != 0 {
		a.Pause = M{"firstDataPoint": int32(le.Uint32(h[16:])), "dataPointCount": int32(le.Uint32(h[20:]))}
	}
	base := math.Float64frombits(le.Uint64(h[24:]))
	data := h[32:]
	cols := []struct {
		name string
		bit  uint32
		size int
	}{
		{"timeMs", 1, 8}, {"workout", 2, 8}, {"fractionalCadence", 256, 8}, {"target", 512, 8}, {"speed", 1024, 8}, {"elevationInMeters", 2048, 8}, {"latitude", 4096, 8}, {"longitude", 8192, 8}, {"grade", 16384, 8}, {"distance", 32768, 8}, {"timeMs", 1, 4}, {"tick", 4, 4}, {"recordedSecond", 16, 4}, {"watts", 32, 4}, {"heartRate", 64, 4}, {"cadence", 128, 4}, {"isUnriddenPlanFill", 8, 1}, {"status", 65536, 1}, {"isHeartRateFilled", 131072, 1}}
	a.Points = make([]M, n)
	for i := range a.Points {
		p := M{"tick": 0, "status": 0, "isUnriddenPlanFill": false, "isHeartRateFilled": false}
		if flags&2 != 0 {
			p["tick"] = i
		}
		a.Points[i] = p
	}
	for _, c := range cols {
		if mask&c.bit == 0 || c.bit == 1 && (flags&8 != 0) != (c.size == 4) || c.bit == 4 && flags&2 != 0 || c.bit == 16 && flags&4 != 0 {
			continue
		}
		if len(data) < n*c.size {
			return ride{}, badChart
		}
		for _, p := range a.Points {
			var v any
			switch c.size {
			case 8:
				v = math.Float64frombits(le.Uint64(data))
			case 4:
				x := int32(le.Uint32(data))
				if x != math.MinInt32 {
					v = float64(x)
					if c.bit == 1 {
						v = base + float64(x)
					}
				}
			case 1:
				v = data[0] != 0
				if c.name == "status" {
					v = int(data[0])
				}
			}
			if x, ok := v.(float64); ok && (math.IsNaN(x) || math.IsInf(x, 0)) {
				v = nil
			}
			p[c.name] = v
			data = data[c.size:]
		}
	}
	if len(data) != 0 {
		return ride{}, badChart
	}
	if flags&4 != 0 {
		for _, p := range a.Points {
			p["recordedSecond"] = p["tick"]
		}
	}
	return a, nil
}
func (q call) ride(id string) (ride, error) {
	if q.c.Cache == nil {
		return q.fetchRide(id)
	}
	b, e := q.c.Activity(q.ctx, id, func() ([]byte, error) {
		a, e := q.fetchRide(id)
		if e != nil {
			return nil, e
		}
		delete(a.Summary, "dataPoints")
		delete(a.Summary, "DataPoints")
		delete(a.Summary, "columns")
		a.Summary = obj(clean(a.Summary))
		return json.Marshal(a)
	})
	if e != nil {
		return ride{}, e
	}
	var a ride
	e = json.Unmarshal(b, &a)
	return a, e
}
func (q call) fetchRide(id string) (ride, error) {
	b, e := q.c.Request(q.ctx, "GET", "/app/api/activities/"+id, nil, map[string]string{"Accept": "application/vnd.trainerroad.activity-details+bin;v=2, application/vnd.trainerroad.activity-details+bin;q=0.95, application/json;q=0.9"})
	if e != nil {
		return ride{}, e
	}
	return decode(b)
}
func survey(s M) M {
	raw := field(s, "surveyResponse")
	r := obj(raw)
	code := first(field(r, "rpe"), r["RPE"])
	label := field(r, "translatedDisplayName")
	labels := []string{"Easy", "Moderate", "Hard", "Very Hard", "All Out"}
	var effort any
	for i, l := range labels {
		if label == l {
			effort = l
		}
		if i < 4 && num(code) == float64(i+1) {
			effort = l
			break
		}
	}
	reasons := []M{}
	for _, v := range rows(field(r, "reasons")) {
		x := pick(v, "id elementKind")
		x["label"] = field(v, "translatedDisplayName")
		if first(x["id"], x["elementKind"], x["label"]) != nil {
			reasons = append(reasons, x)
		}
	}
	status := "answered"
	if raw == nil {
		_, a := s["surveyResponse"]
		_, b := s["SurveyResponse"]
		status = "missing"
		if a || b {
			status = "unanswered"
		}
	} else if first(code, label, field(r, "text")) == nil && len(reasons) == 0 {
		status = "unavailable"
	}
	return merge(pick(r, "isFailSurvey text"), pick(s, "hasSurveyChildren"), M{"status": status, "rpe": effort, "rpeCode": code, "label": label, "reasons": reasons})
}
func stats(ps []M) M {
	out := M{"pointCount": len(ps), "firstTick": nil, "lastTick": nil, "spanSeconds": nil, "kilojoules": nil, "calculatedNormalizedPower": nil}
	for k, suffix := range map[string]string{"watts": "Watts", "heartRate": "HeartRate", "cadence": "Cadence", "target": "TargetWatts", "speed": "Speed", "workout": "Workout"} {
		sum, peak, n := 0., math.Inf(-1), 0
		for _, p := range ps {
			if p[k] != nil {
				v := num(p[k])
				sum += v
				peak = max(peak, v)
				n++
			}
		}
		var avg, high any
		if n > 0 {
			avg = sum / float64(n)
			high = peak
			if k == "watts" {
				out["kilojoules"] = sum / 1000
			}
		}
		out["avg"+suffix] = avg
		if k == "watts" || k == "heartRate" || k == "cadence" {
			out["max"+suffix] = high
		}
	}
	pauses := 0
	window := min(30, len(ps))
	sum, fourth := 0., 0.
	for i, p := range ps {
		if num(p["status"]) == 2 {
			pauses++
		}
		sum += num(p["watts"])
		if i >= window {
			sum -= num(ps[i-window]["watts"])
		}
		if i+1 >= window {
			fourth += math.Pow(sum/float64(window), 4)
		}
	}
	out["pausedSeconds"] = pauses
	if len(ps) > 0 {
		out["firstTick"] = ps[0]["tick"]
		out["lastTick"] = ps[len(ps)-1]["tick"]
		out["spanSeconds"] = num(out["lastTick"]) - num(out["firstTick"]) + 1
		out["calculatedNormalizedPower"] = math.Sqrt(math.Sqrt(fourth / float64(len(ps)-window+1)))
	}
	return out
}
func (q call) activity(name string, args M) (M, error) {
	id := args["activityId"]
	a, e := q.ride(str(id))
	if e != nil {
		return nil, e
	}
	s := a.Summary
	ps := a.Points
	switch name {
	case "get_activity_streams":
		keys := []string{}
		for _, v := range list(args["channels"]) {
			keys = append(keys, str(v))
		}
		if len(keys) == 0 {
			keys = strings.Fields("watts heartRate cadence target workout speed")
		}
		step := max(1, int(num(args["sampleEverySeconds"])))
		streams := []M{}
		for i, p := range ps {
			if i%step != 0 {
				continue
			}
			r := pick(p, "tick recordedSecond")
			for _, k := range keys {
				if p[k] != nil {
					r[k] = p[k]
				}
			}
			streams = append(streams, r)
		}
		return M{"activityId": id, "sampleEverySeconds": step, "channels": keys, "pointCount": len(streams), "totalPoints": len(ps), "streams": streams}, nil
	case "get_activity_intervals":
		ivs := []M{}
		for _, v := range rows(field(s, "intervals")) {
			start, end := num(field(v, "startTick")), num(field(v, "endTick"))
			part := []M{}
			for _, p := range ps {
				if n := num(p["tick"]); start <= n && n < end {
					part = append(part, p)
				}
			}
			x := stats(part)
			ivs = append(ivs, merge(pick(x, "pointCount avgWatts maxWatts avgHeartRate avgCadence avgSpeed pausedSeconds"), M{"intervalId": field(v, "id"), "title": field(v, "title"), "startTick": start, "endTick": end, "durationSeconds": end - start, "isCustom": field(v, "isCustom") == true, "plannedAvgWatts": x["avgTargetWatts"], "workoutAvgWatts": x["avgWorkout"], "normalizedPower": x["calculatedNormalizedPower"]}))
		}
		return M{"activityId": id, "name": field(s, "name"), "intervalCount": len(ivs), "intervals": ivs}, nil
	}
	out := pick(s, "name workoutId date dateUtc normalizedPower ftp powerMeterName notes isCutShort")
	merge(out, optional(s, "excludeFromPersonalRecords excludeFromProgressionHistory excludeFromTrAi useInTssScore isManualMatch isVirtual isVirtualPower isTrWorkoutCompletedInZwift workoutDescription workoutGoalDescription stressEstimateType stressEstimateValue type sport subSport distance customPowerZones effectivePowerTicks"))
	out["matchedActivity"] = nil
	if m := obj(field(s, "matchedActivity")); m != nil {
		out["matchedActivity"] = optional(m, "activityId plannedActivityId originalWorkoutId workoutId profileId name date duration discipline type openType racePriority recommendationReason isAdaptedOverride isManualComplete actualStressType actualStressValue stressEstimateType stressEstimateValue metrics values")
	}
	for k, keys := range map[string]string{"devices": "name type manufacturerName manufacturerId modelName modelNumber hardwareVersion firmwareVersion networkType isPowerSource isRecorder", "syncModels": "integrationId type isConnected isError isProcessing isSynchronized syncableCount", "sourceWorkouts": "name source date fileTicks"} {
		out[k] = transform(field(s, k), func(r M) M { return optional(r, keys) })
	}
	hr, plan := 0, 0
	for _, p := range ps {
		if p["isHeartRateFilled"] == true {
			hr++
		}
		if p["isUnriddenPlanFill"] == true {
			plan++
		}
	}
	st := stats(ps)
	delete(st, "avgWorkout")
	return merge(out, M{"activityId": field(s, "id"), "isOutside": field(s, "isOutside") == true, "isExternal": field(s, "isExternal") == true, "durationSeconds": first(field(s, "durationSeconds"), field(s, "duration"), s["durationInSeconds"]), "plannedTss": first(field(s, "workoutTss"), s["plannedTss"]), "survey": survey(s), "dataQuality": M{"totalPoints": len(ps), "heartRateFilledPoints": hr, "unriddenPlanFillPoints": plan}, "endingPause": a.Pause, "stats": st}), nil
}
