"""CI-only validation. The portable runtime uses Node's standard library."""
import json
from pathlib import Path

from jsonschema import Draft202012Validator

schema = json.loads(Path("docs/manifest.schema.json").read_text())
Draft202012Validator.check_schema(schema)
validator = Draft202012Validator(schema)
demo = json.loads(Path("examples/demo.json").read_text())
validator.validate(demo)
off = {"command": "node", "enabled": False}
validator.validate({"servers": {"ok": {"command": "node"}, "paused": off}})
for servers in [
    {},
    {"paused": off},
    {"text": {"command": "node", "env": {"TOKEN": "dummy"}}},
    {"text": {"command": "node", "args": "wrong"}},
    {"text": {"command": "node", "envVars": ["X=value"]}},
    {"text": {"command": " node"}},
    {"bad.name": {"command": "node"}},
]:
    assert not validator.is_valid({"servers": servers}), servers
print("Manifest schema checks passed")
