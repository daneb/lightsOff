# stockroom

Keeps an inventory in a JSON file. Needs Python 3.11 or newer, and nothing else.

```bash
export PYTHONPATH=src
python -m stockroom add bolt 40 --price 0.10 --min 20
python -m stockroom remove bolt 25
python -m stockroom list
```

## Commands

| Command | What it does |
|---|---|
| `add NAME COUNT [--price P] [--min N] [--pack N]` | Adds pieces of an item, and creates the item if it is new |
| `remove NAME COUNT` | Takes pieces out |
| `list [--low]` | One line per item, by name. `--low` shows only what is running low |
| `value` | What everything is worth |
| `log` | Every change, oldest first |

* The inventory is in `stock.json`. `--file PATH`, before the command, uses another file.
* `--price` is the price of one piece. `--min` is the smallest count you want to have. `--pack` is how many pieces are sold
  together.
* A mistake prints `error: …` to standard error and ends with exit code 1. The file then stays as it was.

## Tests

```bash
uv sync
.venv/bin/python -m pytest -q
```
