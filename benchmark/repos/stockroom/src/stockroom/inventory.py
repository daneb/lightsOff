"""What can be done with an inventory. It is a plain dictionary, as it is in the file."""

from decimal import Decimal, InvalidOperation


class StockError(Exception):
    """A mistake to show to the user."""


def check_count(count):
    if count < 1:
        raise StockError("the count must be at least 1")


def check_price(price):
    """The price as it is stored: text with two decimals."""
    try:
        amount = Decimal(price)
    except InvalidOperation:
        raise StockError(f"'{price}' is not a price") from None
    if not amount.is_finite() or amount < 0 or amount != round(amount, 2):
        raise StockError(f"'{price}' is not a price")
    return f"{amount:.2f}"


def find(stock, name):
    if name not in stock["items"]:
        raise StockError(f"there is no item '{name}'")
    return stock["items"][name]


def record(stock, date, action, name, count):
    stock["log"].append({"date": date, "action": action, "item": name, "count": count})


def add(stock, name, count, date, price=None, minimum=None, pack=None):
    """Adds pieces of an item, and creates the item if it is new."""
    check_count(count)
    if pack is not None and pack < 1:
        raise StockError("a pack must have at least 1 piece")
    if minimum is not None and minimum < 0:
        raise StockError("the minimum can't be negative")
    price = None if price is None else check_price(price)
    item = stock["items"].setdefault(name, {"count": 0, "price": "0.00", "min": 0, "pack": 1})
    item["count"] += count
    if price is not None:
        item["price"] = price
    if minimum is not None:
        item["min"] = minimum
    if pack is not None:
        item["pack"] = pack
    record(stock, date, "add", name, count)


def remove(stock, name, count, date):
    """Takes pieces of an item out."""
    check_count(count)
    item = find(stock, name)
    item["count"] -= count
    record(stock, date, "remove", name, count)


def items(stock, low=False):
    """Names and items, by name. With `low`, only those that are running low."""
    rows = sorted(stock["items"].items())
    if low:
        rows = [(name, item) for name, item in rows if item["count"] < item["min"]]
    return rows


def value(stock):
    """What everything is worth, as text with two decimals."""
    cents = 0
    for item in stock["items"].values():
        cents += int(float(item["price"]) * 100) * item["count"]
    return f"{cents // 100}.{cents % 100:02d}"
