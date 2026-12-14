package main

import (
	"bufio"
	"bytes"
	"path/filepath"
	"strings"
	"testing"
)

func TestDirectoryUsesHome(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	if got := serverDirectory("meta-ads"); got != filepath.Join(home, ".mcp_orchestrator", "meta-ads") {
		t.Fatalf("unexpected path %q", got)
	}
	for _, id := range []string{"", ".", "..", "../a", "a/b", "a\\b", "/root"} {
		if serverDirectory(id) != "" {
			t.Fatalf("accepted invalid ID %q", id)
		}
	}
}

func TestStdioSkipsNotificationsAndPreservesPingID(t *testing.T) {
	proxy := NewStdioProxy("")
	proxy.reader = bufio.NewReader(strings.NewReader(`{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","method":"ping","id":0}
`))
	var out bytes.Buffer
	proxy.writer = bufio.NewWriter(&out)
	for i := 0; i < 2; i++ {
		if err := proxy.handleMessage(); err != nil {
			t.Fatal(err)
		}
	}
	if out.String() != "{\"id\":0,\"result\":{},\"jsonrpc\":\"2.0\"}\n" {
		t.Fatal(out.String())
	}
}

func TestPaginationBounds(t *testing.T) {
	proxy := NewStdioProxy("")
	tools := []interface{}{"one", "two"}
	for _, pair := range [][2]int{{1, -1}, {-1, 1}, {2, 2}, {0, 0}} {
		if len(proxy.paginateTools(tools, pair[0], pair[1])) != 0 {
			t.Fatal(pair)
		}
	}
	if got := proxy.paginateTools(tools, int(^uint(0)>>1), 1); len(got) != 1 || got[0] != "two" {
		t.Fatal(got)
	}
}
