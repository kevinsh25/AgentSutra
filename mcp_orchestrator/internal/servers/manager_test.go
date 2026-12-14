package servers

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPrivateSettings(t *testing.T) {
	dir := t.TempDir()
	m := &Manager{basePath: dir, servers: map[string]*ServerConfig{}}
	if err := m.createEnvFile(dir, map[string]string{"TEST": "first\nSECOND=value"}); err == nil {
		t.Fatal("accepted multiline setting")
	}
	if err := m.createEnvFile(dir, map[string]string{"TEST": "first"}); err != nil {
		t.Fatal(err)
	}
	if err := m.createEnvFile(dir, map[string]string{"TEST": "changed"}); err == nil {
		t.Fatal("overwrote existing settings")
	}
	info, err := os.Stat(filepath.Join(dir, ".env"))
	if err != nil || info.Mode().Perm()&0077 != 0 {
		t.Fatal("expected private permissions", err)
	}
	if err := m.cloneRepo("", dir); err == nil {
		t.Fatal("reinstall must leave existing directories in place")
	}
	env, err := m.loadEnvFile(dir)
	if err != nil || env["TEST"] != "first" {
		t.Fatal("original setting lost", err)
	}
}

func TestValidationIsIndependentOfClaude(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	cfg := filepath.Join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")
	if err := os.MkdirAll(filepath.Dir(cfg), 0700); err != nil {
		t.Fatal(err)
	}
	const original = `{"preferences":{"keep":true},"mcpServers":{"local":{"command":"local"}}}`
	if err := os.WriteFile(cfg, []byte(original), 0600); err != nil {
		t.Fatal(err)
	}
	validator := NewConfigValidator(home)
	for _, action := range []string{"create_claude_config", "fix_orchestrator_path", "add_orchestrator_config"} {
		err := validator.AutoFixIssues(ValidationResult{Suggestions: []ValidationSuggestion{{Action: action, AutoFix: true}}})
		if err != nil {
			t.Fatal(err)
		}
	}
	if data, err := os.ReadFile(cfg); err != nil || string(data) != original {
		t.Fatal("unexpected change to client settings", err)
	}
}
