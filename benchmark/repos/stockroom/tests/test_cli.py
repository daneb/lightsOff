import json
from datetime import date

import pytest

from stockroom.cli import main


@pytest.fixture
def stockroom(tmp_path, capsys):
    """Runs a command on an inventory of its own. Returns the exit code, the output and the errors."""

    def run(*args):
        code = main(["--file", str(tmp_path / "stock.json"), *args])
        out, err = capsys.readouterr()
        return code, out, err

    run.file = tmp_path / "stock.json"
    return run


def test_adds_and_lists_items(stockroom):
    stockroom("add", "nut", "5")
    stockroom("add", "bolt", "40")
    stockroom("add", "nut", "2")
    assert stockroom("list") == (0, "bolt: 40\nnut: 7\n", "")


def test_removes_pieces(stockroom):
    stockroom("add", "bolt", "40")
    assert stockroom("remove", "bolt", "15") == (0, "", "")
    assert stockroom("list")[1] == "bolt: 25\n"


def test_lists_what_is_running_low(stockroom):
    stockroom("add", "bolt", "5", "--min", "20")
    stockroom("add", "nut", "50", "--min", "20")
    stockroom("add", "washer", "1")
    assert stockroom("list", "--low")[1] == "bolt: 5\n"


def test_adds_up_the_value(stockroom):
    assert stockroom("value")[1] == "0.00\n"
    stockroom("add", "bolt", "4", "--price", "0.25")
    stockroom("add", "hammer", "1", "--price", "12.5")
    assert stockroom("value")[1] == "13.50\n"


def test_logs_every_change(stockroom):
    stockroom("add", "bolt", "40")
    stockroom("remove", "bolt", "15")
    today = date.today().isoformat()
    assert stockroom("log")[1] == f"{today} add bolt 40\n{today} remove bolt 15\n"


def test_keeps_the_price_the_minimum_and_the_pack(stockroom):
    stockroom("add", "bolt", "40", "--price", "0.1", "--min", "20", "--pack", "10")
    stockroom("add", "bolt", "1")
    saved = json.loads(stockroom.file.read_text())
    assert saved["items"] == {"bolt": {"count": 41, "price": "0.10", "min": 20, "pack": 10}}


@pytest.mark.parametrize(
    "args",
    [
        ("add", "bolt", "0"),
        ("remove", "bolt", "0"),
        ("remove", "nail", "1"),
        ("add", "bolt", "1", "--price", "cheap"),
        ("add", "bolt", "1", "--price", "-1"),
        ("add", "bolt", "1", "--price", "0.123"),
        ("add", "bolt", "1", "--min", "-1"),
        ("add", "bolt", "1", "--pack", "0"),
    ],
)
def test_a_mistake_changes_nothing(stockroom, args):
    stockroom("add", "bolt", "5")
    before = stockroom.file.read_text()
    code, out, err = stockroom(*args)
    assert (code, out) == (1, "")
    assert err.startswith("error: ")
    assert stockroom.file.read_text() == before
