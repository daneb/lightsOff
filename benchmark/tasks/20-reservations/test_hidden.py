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


def fails(stockroom, *args):
    before = stockroom.file.read_text()
    code, out, err = stockroom(*args)
    return (code, out) == (1, "") and err.startswith("error: ") and stockroom.file.read_text() == before


# > `list` shows the full count and adds the reserved pieces if there are any: `bolt: 40 (15 reserved)`.
def test_shows_what_is_reserved(stockroom):
    stockroom("add", "bolt", "40")
    stockroom("add", "nut", "3")
    assert stockroom("reserve", "bolt", "10")[0] == 0
    assert stockroom("reserve", "bolt", "5")[0] == 0
    assert stockroom("list")[1] == "bolt: 40 (15 reserved)\nnut: 3\n"
    assert stockroom("release", "bolt", "15")[0] == 0
    assert stockroom("list")[1] == "bolt: 40\nnut: 3\n"


# > `reserve` fails if fewer pieces are available. `release` fails if fewer are reserved. `remove` fails if fewer are available.
def test_guards_what_is_reserved(stockroom):
    stockroom("add", "bolt", "40")
    stockroom("reserve", "bolt", "15")
    assert fails(stockroom, "reserve", "bolt", "26")
    assert fails(stockroom, "remove", "bolt", "26")
    assert fails(stockroom, "release", "bolt", "16")
    assert stockroom("remove", "bolt", "20")[0] == 0
    assert stockroom("reserve", "bolt", "5")[0] == 0
    assert stockroom("list")[1] == "bolt: 20 (20 reserved)\n"


# > So are an unknown item and a count below 1.
def test_refuses_mistakes(stockroom):
    stockroom("add", "bolt", "40")
    stockroom("reserve", "bolt", "15")
    for command in ("reserve", "release"):
        assert fails(stockroom, command, "nail", "1")
        assert fails(stockroom, command, "bolt", "0")


# > `list --low` and `value` keep using the full count.
def test_low_and_value_use_the_full_count(stockroom):
    stockroom("add", "bolt", "40", "--min", "30", "--price", "0.50")
    stockroom("reserve", "bolt", "15")
    assert stockroom("list", "--low")[1] == ""
    assert stockroom("value")[1] == "20.00\n"


# > `log` shows both commands, such as `2026-03-02 reserve bolt 15`.
def test_logs_reservations(stockroom):
    stockroom("add", "bolt", "40")
    stockroom("reserve", "bolt", "15")
    stockroom("release", "bolt", "5")
    lines = stockroom("log")[1].splitlines()
    assert [line.split(" ", 1)[1] for line in lines] == ["add bolt 40", "reserve bolt 15", "release bolt 5"]


# > Files written before this version still work.
def test_reads_an_older_file(stockroom):
    old = {"items": {"bolt": {"count": 5, "price": "0.10", "min": 0, "pack": 1}}, "log": []}
    stockroom.file.write_text(json.dumps(old))
    assert stockroom("list")[1] == "bolt: 5\n"
    assert fails(stockroom, "release", "bolt", "1")
    assert stockroom("remove", "bolt", "1")[0] == 0
    assert stockroom("reserve", "bolt", "4")[0] == 0
    assert stockroom("list")[1] == "bolt: 4 (4 reserved)\n"
