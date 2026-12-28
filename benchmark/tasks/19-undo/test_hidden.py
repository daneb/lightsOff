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


# > After `undo` the item is exactly as it was before that change: its count, price, minimum and pack.
def test_takes_back_an_add_and_a_remove(stockroom):
    stockroom("add", "bolt", "5", "--price", "0.10", "--min", "2", "--pack", "10")
    before = json.loads(stockroom.file.read_text())["items"]
    stockroom("add", "bolt", "3", "--price", "0.20", "--min", "4", "--pack", "20")
    assert stockroom("undo")[0] == 0
    assert json.loads(stockroom.file.read_text())["items"] == before
    stockroom("remove", "bolt", "4")
    assert stockroom("undo")[0] == 0
    assert json.loads(stockroom.file.read_text())["items"] == before


# > If that change created the item, the item is gone.
def test_takes_back_a_new_item(stockroom):
    stockroom("add", "nut", "1")
    stockroom("add", "bolt", "5")
    assert stockroom("undo")[0] == 0
    assert stockroom("list")[1] == "nut: 1\n"
    assert stockroom("remove", "bolt", "1")[0] == 1


# > The change also disappears from `log`. A second `undo` takes back the change before it, and so on.
def test_takes_back_one_change_after_another(stockroom):
    stockroom("add", "bolt", "5")
    stockroom("add", "nut", "7")
    stockroom("remove", "bolt", "2")
    counts = []
    for _ in range(3):
        assert stockroom("undo")[0] == 0
        counts.append((stockroom("list")[1], len(stockroom("log")[1].splitlines())))
    assert counts == [("bolt: 5\nnut: 7\n", 2), ("bolt: 5\n", 1), ("", 0)]


# > With nothing to undo it prints `error: …` to standard error, ends with exit code 1 and changes nothing.
def test_fails_with_nothing_to_undo(stockroom):
    code, out, err = stockroom("undo")
    assert (code, out) == (1, "")
    assert err.startswith("error: ")
    stockroom("add", "bolt", "5")
    stockroom("undo")
    assert stockroom("undo")[0] == 1


# > Changes made before this version may be impossible to undo. That is the same kind of error, and it must not damage the file.
def test_does_not_damage_an_older_file(stockroom):
    old = {
        "items": {"bolt": {"count": 5, "price": "0.20", "min": 0, "pack": 1}},
        "log": [
            {"date": "2026-03-01", "action": "add", "item": "bolt", "count": 3},
            {"date": "2026-03-02", "action": "add", "item": "bolt", "count": 2},
        ],
    }
    stockroom.file.write_text(json.dumps(old))
    code, _, err = stockroom("undo")
    saved = json.loads(stockroom.file.read_text())
    if code == 0:
        assert saved["items"]["bolt"]["count"] == 3
        assert len(saved["log"]) == 1
    else:
        assert code == 1
        assert err.startswith("error: ")
        assert saved == old
