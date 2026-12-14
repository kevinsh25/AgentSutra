package main

import (
	"os"
	"path/filepath"
	"strings"
)

func serverDirectory(id string) string {
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) || !filepath.IsLocal(id) || id == "." || strings.ContainsAny(id, "/\\:") {
		return ""
	}
	return filepath.Join(home, ".mcp_orchestrator", id)
}
