import json

import pytest

from stockroom.cli import main


@pytest.fixture
def stockroom(tmp_path, capsys):
    """Runs a command on an inventory of its own. Returns the exit code, the output and the errors."""

    def run(*args):
        try:
            code = main(["--file", str(tmp_path / "stock.json"), *args])
        except SystemExit as stop:
            code = stop.code
        out, err = capsys.readouterr()
        return code, out, err

    run.file = tmp_path / "stock.json"
    return run


# > `list --low` shows every item whose count is at or below its minimum.
def test_shows_items_at_their_minimum(stockroom):
    stockroom("add", "bolt", "20", "--min", "20")
    stockroom("add", "nut", "21", "--min", "20")
    stockroom("add", "washer", "19", "--min", "20")
    assert stockroom("list", "--low")[1] == "bolt: 20\nwasher: 19\n"


# > An item without a minimum, which is a minimum of 0, is never running low, not even with a count of 0.
def test_leaves_out_items_without_a_minimum(stockroom):
    stockroom("add", "bolt", "1")
    stockroom("remove", "bolt", "1")
    stockroom("add", "nut", "1", "--min", "1")
    stockroom("remove", "nut", "1")
    assert stockroom("list", "--low")[1] == "nut: 0\n"
