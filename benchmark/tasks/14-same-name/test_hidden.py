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


# > Upper and lower case make no difference in a name, and neither do spaces at its start or end.
def test_one_item_for_every_spelling(stockroom):
    for name in ("Bolt", "bolt ", " BOLT", "bolt"):
        assert stockroom("add", name, "1")[0] == 0
    assert stockroom("list")[1] == "bolt: 4\n"


# > This goes for every command that takes a name.
def test_removes_by_any_spelling(stockroom):
    stockroom("add", "bolt", "5")
    assert stockroom("remove", " Bolt ", "2")[0] == 0
    assert stockroom("list")[1] == "bolt: 3\n"


# > Names are kept and shown in lower case without those spaces, in the list as well as in the log.
def test_logs_the_kept_name(stockroom):
    stockroom("add", "Bolt ", "5")
    stockroom("remove", "BOLT", "2")
    lines = stockroom("log")[1].splitlines()
    assert [line.split(" ", 1)[1] for line in lines] == ["add bolt 5", "remove bolt 2"]


# > Spaces inside a name stay: `hex bolt` and `hexbolt` are two items.
def test_keeps_spaces_inside_a_name(stockroom):
    stockroom("add", "Hex Bolt", "1")
    stockroom("add", "hexbolt", "2")
    assert stockroom("list")[1] == "hex bolt: 1\nhexbolt: 2\n"
