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


HEADER = "name,count,price,min\n"


@pytest.fixture
def load(stockroom, tmp_path):
    def run(rows, header=HEADER):
        file = tmp_path / "delivery.csv"
        file.write_text(header + rows, encoding="utf-8")
        return stockroom("import", str(file))

    return run


def saved(stockroom):
    return json.loads(stockroom.file.read_text())


# > A row does what `add` does with those values, and is logged as an `add`.
def test_adds_every_row(stockroom, load):
    stockroom("add", "bolt", "2", "--pack", "10")
    assert load("bolt,40,0.10,20\nnut,15,,\n")[0] == 0
    assert saved(stockroom)["items"] == {
        "bolt": {"count": 42, "price": "0.10", "min": 20, "pack": 10},
        "nut": {"count": 15, "price": "0.00", "min": 0, "pack": 1},
    }
    lines = stockroom("log")[1].splitlines()
    assert [line.split(" ", 1)[1] for line in lines] == ["add bolt 2", "add bolt 40", "add nut 15"]


# > An empty `price` or `min` is the same as not giving it.
def test_an_empty_value_changes_nothing(stockroom, load):
    stockroom("add", "bolt", "2", "--price", "0.30", "--min", "7")
    assert load("bolt,1,,\n")[0] == 0
    assert saved(stockroom)["items"]["bolt"] == {"count": 3, "price": "0.30", "min": 7, "pack": 1}


# > If any row is wrong, nothing is imported and the exit code is 1.
def test_imports_all_or_nothing(stockroom, load):
    stockroom("add", "bolt", "2")
    before = stockroom.file.read_text()
    code, _, err = load("bolt,40,0.10,20\nnut,none,,\n")
    assert code == 1
    assert "row 3: " in err
    assert stockroom.file.read_text() == before


# > Every wrong row then gets a line on standard error that starts with its number: `row 3: …`. The header is row 1.
# > A row is wrong when `add` would refuse it, when `count` or `min` isn't a whole number, or when the name is empty.
def test_names_every_wrong_row(stockroom, load):
    rows = ["bolt,0,,", "bolt,1,,", "bolt,x,,", "bolt,1,cheap,", "bolt,1,,2.5", "bolt,1,,-1", ",1,,", "nut,2,,"]
    code, _, err = load("\n".join(rows) + "\n")
    assert code == 1
    named = [line.split(":")[0] for line in err.splitlines() if line.startswith("row ")]
    assert named == ["row 2", "row 4", "row 5", "row 6", "row 7", "row 8"]


# > The same item can be in several rows. Values in double quotes work, such as `"bolt, long",5,,`.
def test_reads_repeated_and_quoted_names(stockroom, load):
    assert load('"bolt, long",5,,\n"bolt, long",6,,\n')[0] == 0
    assert stockroom("list")[1] == "bolt, long: 11\n"


# > A file that doesn't exist prints `error: …` and ends with exit code 1.
def test_needs_a_file(stockroom, tmp_path):
    code, _, err = stockroom("import", str(tmp_path / "nothing.csv"))
    assert code == 1
    assert err.startswith("error: ")
