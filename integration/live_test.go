package integration

import (
	"context"
	"os"
	"testing"
	"time"

	"github.com/pashol/trainerroad-mcp/internal/server"
	"github.com/pashol/trainerroad-mcp/internal/tools"
	"github.com/pashol/trainerroad-mcp/internal/tr"
)

// This opt-in smoke test never logs upstream responses or changes a calendar.
func TestLiveReads(t *testing.T) {
	if os.Getenv("SMOKE_CONFIRM") != "1" {
		t.Skip("requires explicit live account approval")
	}
	cfg, e := server.Load()
	if e != nil {
		t.Fatal("invalid live configuration")
	}
	c := tr.New(cfg.Username, cfg.Password, nil)
	today := tr.Today(time.Now(), cfg.Zone)
	cases := map[string]M{"get_profile": {}, "get_training_plan": {}, "get_calendar": {"start": today, "end": tr.Add(today, 2)}, "get_progression_levels": {}, "search_workouts": {"limit": 1}}
	for _, tool := range tools.ReadTools(c, cfg.Zone) {
		args, ok := cases[tool.Name]
		if !ok {
			continue
		}
		t.Run(tool.Name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
			defer cancel()
			result, e := tool.Run(ctx, args)
			if e != nil || result == nil {
				t.Fatal("read failed; upstream response suppressed")
			}
		})
		delete(cases, tool.Name)
	}
	if len(cases) != 0 {
		t.Fatal("missing tool registrations")
	}
}
