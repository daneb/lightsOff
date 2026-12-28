"""Reads and writes the inventory file."""

import json
from pathlib import Path


def load(path):
    """The inventory in a file, or an empty one when there is no file yet."""
    file = Path(path)
    if not file.exists():
        return {"items": {}, "log": []}
    return json.loads(file.read_text(encoding="utf-8"))


def save(path, stock):
    Path(path).write_text(json.dumps(stock, indent=2) + "\n", encoding="utf-8")
