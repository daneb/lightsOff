"""The command line."""

import argparse
import sys
from datetime import date

from stockroom import inventory, store


def parser():
    p = argparse.ArgumentParser(prog="stockroom", description="Keeps an inventory in a JSON file.")
    p.add_argument("--file", default="stock.json", help="the inventory file (default: stock.json)")
    commands = p.add_subparsers(dest="command", required=True)

    add = commands.add_parser("add", help="add pieces of an item")
    add.add_argument("name")
    add.add_argument("count", type=int)
    add.add_argument("--price", help="the price of one piece")
    add.add_argument("--min", type=int, help="the smallest count you want to have")
    add.add_argument("--pack", type=int, help="how many pieces are sold together")

    remove = commands.add_parser("remove", help="take pieces of an item out")
    remove.add_argument("name")
    remove.add_argument("count", type=int)

    show = commands.add_parser("list", help="show the items")
    show.add_argument("--low", action="store_true", help="only what is running low")

    commands.add_parser("value", help="show what everything is worth")
    commands.add_parser("log", help="show every change")
    return p


def run(args, stock):
    """Does what a command asks for. Returns whether the inventory changed."""
    today = date.today().isoformat()
    if args.command == "add":
        inventory.add(stock, args.name, args.count, today, price=args.price, minimum=args.min, pack=args.pack)
        return True
    if args.command == "remove":
        inventory.remove(stock, args.name, args.count, today)
        return True
    if args.command == "list":
        for name, item in inventory.items(stock, low=args.low):
            print(f"{name}: {item['count']}")
    elif args.command == "value":
        print(inventory.value(stock))
    elif args.command == "log":
        for change in stock["log"]:
            print(f"{change['date']} {change['action']} {change['item']} {change['count']}")
    return False


def main(argv=None):
    args = parser().parse_args(argv)
    try:
        stock = store.load(args.file)
        if run(args, stock):
            store.save(args.file, stock)
    except inventory.StockError as error:
        print(f"error: {error}", file=sys.stderr)
        return 1
    return 0
