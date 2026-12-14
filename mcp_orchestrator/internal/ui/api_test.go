package ui

import (
	"testing"

	"mcp_orchestrator/internal/servers"
)

func TestPublicServerExcludesEnvironment(t *testing.T) {
	source := &servers.ServerConfig{Env: map[string]string{"DEMO": "local"}}
	view := publicServer(source)
	if view.Env == nil || len(view.Env) != 0 || view.Args == nil || source.Env["DEMO"] != "local" {
		t.Fatal("the UI needs an empty environment and a non-null argument list")
	}
}
