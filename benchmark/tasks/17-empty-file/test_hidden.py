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


# > A file that is empty, or has only spaces and line breaks, is treated as if there was no file yet.
@pytest.mark.parametrize("text", ["", "\n", "  \r\n\t\n"])
def test_an_empty_file_is_an_empty_inventory(stockroom, text):
    stockroom.file.write_text(text)
    assert stockroom("list") == (0, "", "")
    assert stockroom("value") == (0, "0.00\n", "")
    assert stockroom("log") == (0, "", "")


# > `add` then writes a normal one.
def test_can_add_to_an_empty_file(stockroom):
    stockroom.file.write_text("")
    assert stockroom("add", "bolt", "5")[0] == 0
    assert json.loads(stockroom.file.read_text())["items"]["bolt"]["count"] == 5
    assert stockroom("list")[1] == "bolt: 5\n"


# > A file with anything else that isn't valid JSON must still fail, and must stay as it is.
@pytest.mark.parametrize("text", ['{"items": {"bolt": {"count": 5', "bolt 5", "{"])
def test_a_broken_file_still_fails(stockroom, text):
    stockroom.file.write_text(text)
    for args in (("list",), ("add", "bolt", "5")):
        try:
            code = stockroom(*args)[0]
        except Exception:
            code = 1
        assert code != 0
        assert stockroom.file.read_text() == text
