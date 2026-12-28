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


# > With `--packs`, the count given to `add` and `remove` is in packs.
def test_adds_and_removes_packs(stockroom):
    stockroom("add", "bolt", "3", "--pack", "10")
    assert stockroom("add", "bolt", "4", "--packs")[0] == 0
    assert stockroom("list")[1] == "bolt: 43\n"
    assert stockroom("remove", "bolt", "2", "--packs")[0] == 0
    assert stockroom("remove", "bolt", "1")[0] == 0
    assert stockroom("list")[1] == "bolt: 22\n"


# > If `add` gets `--pack` as well, that new size is the one that counts, also for a new item.
def test_uses_the_new_size(stockroom):
    stockroom("add", "bolt", "2", "--pack", "10", "--packs")
    assert stockroom("list")[1] == "bolt: 20\n"
    stockroom("add", "bolt", "2", "--pack", "25", "--packs")
    assert stockroom("list")[1] == "bolt: 70\n"
    stockroom("add", "nut", "3", "--packs")
    assert stockroom("list")[1] == "bolt: 70\nnut: 3\n"


# > `list --packs` shows full packs and what is left over, always both: `bolt: 4 packs + 3` or `bolt: 0 packs + 5`.
# > For exactly one pack it is `bolt: 1 pack + 0`.
def test_lists_packs(stockroom):
    stockroom("add", "bolt", "43", "--pack", "10")
    stockroom("add", "nut", "5", "--pack", "10")
    stockroom("add", "screw", "10", "--pack", "10")
    assert stockroom("list", "--packs")[1] == "bolt: 4 packs + 3\nnut: 0 packs + 5\nscrew: 1 pack + 0\n"


# > An item with a pack of 1 is shown as it is without `--packs`.
def test_lists_single_pieces(stockroom):
    stockroom("add", "lamp", "7")
    assert stockroom("list", "--packs")[1] == "lamp: 7\n"


# > The file and `log` keep counting pieces.
def test_logs_pieces(stockroom):
    stockroom("add", "bolt", "4", "--pack", "10", "--packs")
    stockroom("remove", "bolt", "1", "--packs")
    lines = stockroom("log")[1].splitlines()
    assert [line.split(" ", 1)[1] for line in lines] == ["add bolt 40", "remove bolt 10"]
    assert json.loads(stockroom.file.read_text())["items"]["bolt"]["count"] == 30


# > With `--packs`, the count given to `add` and `remove` is in packs.
@pytest.mark.parametrize("args", [("add", "bolt", "0"), ("remove", "bolt", "0"), ("remove", "nail", "1")])
def test_a_mistake_is_still_a_mistake(stockroom, args):
    stockroom("add", "bolt", "20", "--pack", "10")
    before = stockroom.file.read_text()
    code, _, err = stockroom(*args, "--packs")
    assert code == 1
    assert err.startswith("error: ")
    assert stockroom.file.read_text() == before
