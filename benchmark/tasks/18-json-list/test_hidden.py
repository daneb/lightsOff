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


def as_json(stockroom, *args):
    code, out, err = stockroom("list", "--json", *args)
    assert (code, err) == (0, "")
    return json.loads(out)


# > prints one JSON array and nothing else, with an object for each item, in the same order as `list`
# > The price is text with two decimals, such as `"0.10"`, and the others are numbers.
def test_prints_every_item(stockroom):
    stockroom("add", "nut", "7")
    stockroom("add", "bolt", "5", "--price", "0.1", "--min", "2", "--pack", "10")
    assert as_json(stockroom) == [
        {"name": "bolt", "count": 5, "price": "0.10", "min": 2, "pack": 10},
        {"name": "nut", "count": 7, "price": "0.00", "min": 0, "pack": 1},
    ]


# > It can be combined with `--low`, and then has only what is running low.
def test_can_be_combined_with_low(stockroom):
    stockroom("add", "bolt", "5", "--min", "20")
    stockroom("add", "nut", "50", "--min", "20")
    assert [item["name"] for item in as_json(stockroom, "--low")] == ["bolt"]


# > Without items it prints an empty array.
def test_prints_an_empty_array(stockroom):
    assert as_json(stockroom) == []


# > `list` without `--json` is the same as now.
def test_plain_list_is_the_same(stockroom):
    stockroom("add", "bolt", "5")
    assert stockroom("list") == (0, "bolt: 5\n", "")
