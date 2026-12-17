# Homebrew formula for the AgentSutra command line. It installs the package that is published on npm, with
# Homebrew's own Node. Fill in the placeholders with `node packaging/update.mjs`; do not edit them by hand.
# This file is a template: it belongs in your tap repository (Formula/agentsutra.rb), see packaging/README.md.
class Agentsutra < Formula
  desc "Run your coding agents side by side: one local app with worktrees, diffs and approvals"
  homepage "https://github.com/kevinsh25/AgentSutra"
  url "{{TARBALL_URL}}"
  sha256 "{{TARBALL_SHA256}}"
  license "MIT"

  depends_on "node"

  def install
    # The package has no npm dependencies, so this copies it into libexec and links the bin entry.
    system "npm", "install", *std_npm_args
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/agentsutra --version")
    assert_match "Manifest OK", shell_output("#{bin}/agentsutra check #{libexec}/lib/node_modules/agentsutra/examples/demo.json")
  end
end
