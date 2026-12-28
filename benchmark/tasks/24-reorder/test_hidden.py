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


# > It has a line for every item with a count below its minimum, sorted by name: `bolt: 2 packs (20)`.
# > One pack is written as `nut: 1 pack (50)`.
def test_lists_what_is_needed(stockroom):
    stockroom("add", "nut", "1", "--min", "20", "--pack", "50")
    stockroom("add", "bolt", "5", "--min", "20", "--pack", "10")
    stockroom("add", "lamp", "9", "--min", "2")
    stockroom("add", "screw", "3")
    assert stockroom("reorder") == (0, "bolt: 2 packs (20)\nnut: 1 pack (50)\n", "")


# > The number of packs is the smallest that brings the count to the minimum or above.
@pytest.mark.parametrize(
    ("count", "line"),
    [("10", "1 pack (10)"), ("11", "1 pack (10)"), ("9", "2 packs (20)"), ("1", "2 packs (20)"), ("19", "1 pack (10)")],
)
def test_buys_no_more_than_needed(stockroom, count, line):
    stockroom("add", "bolt", count, "--min", "20", "--pack", "10")
    assert stockroom("reorder")[1] == f"bolt: {line}\n"


# > The number of packs is the smallest that brings the count to the minimum or above.
def test_counts_single_pieces_as_packs_of_one(stockroom):
    stockroom("add", "lamp", "1", "--min", "4")
    assert stockroom("reorder")[1] == "lamp: 3 packs (3)\n"


# > An item exactly at its minimum isn't in the list.
# > With nothing to reorder it prints `nothing to reorder`. The exit code is 0 either way.
def test_can_have_nothing_to_reorder(stockroom):
    assert stockroom("reorder") == (0, "nothing to reorder\n", "")
    stockroom("add", "bolt", "20", "--min", "20", "--pack", "10")
    assert stockroom("reorder") == (0, "nothing to reorder\n", "")


# > The inventory and the log don't change.
def test_changes_nothing(stockroom):
    stockroom("add", "bolt", "5", "--min", "20", "--pack", "10")
    before = json.loads(stockroom.file.read_text())
    stockroom("reorder")
    assert json.loads(stockroom.file.read_text()) == before
