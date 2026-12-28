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


# > it prints `error: …` to standard error, ends with exit code 1 and changes nothing
def test_refuses_to_remove_more_than_there_is(stockroom):
    stockroom("add", "bolt", "5")
    before = stockroom.file.read_text()
    code, out, err = stockroom("remove", "bolt", "6")
    assert (code, out) == (1, "")
    assert err.startswith("error: ")
    assert stockroom.file.read_text() == before


# > Removing every piece still works. The item stays in the list, with a count of 0.
def test_removes_every_piece(stockroom):
    stockroom("add", "bolt", "5")
    assert stockroom("remove", "bolt", "4")[0] == 0
    assert stockroom("remove", "bolt", "1")[0] == 0
    assert stockroom("list")[1] == "bolt: 0\n"
    assert stockroom("remove", "bolt", "1")[0] == 1
