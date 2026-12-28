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


DAYS = ["2026-02-28", "2026-03-01", "2026-03-15", "2026-03-31", "2026-04-01"]


@pytest.fixture
def log(stockroom):
    """Runs `log` on an inventory with one change on each of DAYS. Returns the days it shows."""
    changes = [{"date": day, "action": "add", "item": "bolt", "count": 1} for day in DAYS]
    items = {"bolt": {"count": len(DAYS), "price": "0.00", "min": 0, "pack": 1}}
    stockroom.file.write_text(json.dumps({"items": items, "log": changes}))

    def run(*args):
        code, out, err = stockroom("log", *args)
        assert (code, err) == (0, "")
        assert all(line.endswith(" add bolt 1") for line in out.splitlines())
        return [line.split()[0] for line in out.splitlines()]

    return run


# > shows the changes of March, including those on the first and the last day
def test_shows_a_month(log):
    assert log("--from", "2026-03-01", "--to", "2026-03-31") == DAYS[1:4]
    assert log("--from", "2026-03-15", "--to", "2026-03-15") == DAYS[2:3]


# > Either option can be left out, and then there is no limit on that side.
# > The lines and their order are the same as now.
def test_either_side_can_be_open(log):
    assert log("--from", "2026-03-15") == DAYS[2:]
    assert log("--to", "2026-03-15") == DAYS[:3]
    assert log() == DAYS


# > A date that doesn't exist, such as `2026-02-30`, or isn't a date at all is a mistake like the others
# > So is a `--from` that is later than `--to`.
@pytest.mark.parametrize(
    "args",
    [
        ("--from", "2026-02-30"),
        ("--to", "2026-13-01"),
        ("--to", "yesterday"),
        ("--from", "2026-03-31", "--to", "2026-03-01"),
    ],
)
def test_refuses_a_wrong_date(stockroom, log, args):
    code, out, err = stockroom("log", *args)
    assert (code, out) == (1, "")
    assert err.startswith("error: ")


# > If there are no changes in between, nothing is printed and the exit code is 0.
def test_can_be_empty(log):
    assert log("--from", "2026-03-02", "--to", "2026-03-14") == []
