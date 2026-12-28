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


# > `value` is exact for every price that `add` accepts, for any count.
def test_every_price_is_exact(stockroom):
    for cents in range(1, 200):
        price = f"{cents // 100}.{cents % 100:02d}"
        stockroom.file.unlink(missing_ok=True)
        stockroom("add", "lamp", "1", "--price", price)
        assert stockroom("value")[1] == f"{price}\n"


def add_up(stockroom, *rows):
    stockroom.file.unlink(missing_ok=True)
    for number, (count, price) in enumerate(rows):
        stockroom("add", f"item{number}", str(count), "--price", price)
    return stockroom("value")[1]


# > for any count
def test_large_counts_are_exact(stockroom):
    assert add_up(stockroom, (100, "19.99")) == "1999.00\n"
    assert add_up(stockroom, (90071992547409931, "0.01")).endswith(".31\n")


# > for any count
def test_adds_up_items_exactly(stockroom):
    assert add_up(stockroom, (3, "0.29"), (7, "1.15"), (1, "4.35")) == "13.27\n"


# > It is still printed with two decimals and without separators, such as `13.50` or `1999.00`.
def test_keeps_the_format(stockroom):
    assert stockroom("value")[1] == "0.00\n"
    assert add_up(stockroom, (4, "0.25"), (1, "12.5")) == "13.50\n"
    assert add_up(stockroom, (1000, "1000")) == "1000000.00\n"
