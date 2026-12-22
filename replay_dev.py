"""Local check for this entry and kit buy-and-hold. Run with python3 replay_dev.py KIT."""
import argparse
import gzip
import json
import math
import subprocess
from pathlib import Path

UNIT = 10**6
START = 10_000 * UNIT
HOUR = 3_600_000
CAPS = dict(max_orders_per_bar=16, max_open_positions=10, max_weight_bps=2500,
            shorts=False, leverage=False)
FEES = dict(fee_bps=10, slippage_bps=5, min_notional_quote_units=str(UNIT))
BOT = Path(__file__).with_name("main.ts")


def dataset(kit):
    root = kit / "dataset"
    meta = json.loads((root / "manifest.json").read_text())
    symbols, rows = [], {}
    for item in meta["symbols"]:
        symbols.append({k: item[k] for k in ("symbol", "mint", "price_scale", "qty_scale")})
        with gzip.open(root / item["file"]) as file:
            for b in map(json.loads, file):
                bar = {k: b[k] for k in ("t", "o", "h", "l", "c", "v", "o_depth", "c_depth")}
                rows.setdefault(b["t"], {})[item["symbol"]] = dict(bar, symbol=item["symbol"])
    assert all(len(row) == len(symbols) for row in rows.values())
    return symbols, [rows[t] for t in sorted(rows)]


def execute(order, bar, scale, previous, flatten=False, reject=False):
    # Each symbol meets a fresh pool at each open. Combine all hops before rounding.
    ref = "c" if flatten else "o"
    p = int(bar[ref])
    depths = list(map(int, bar[ref + "_depth"]))
    den = math.prod(depths)
    slope = sum(den // d for d in depths)
    limit = order["max_slippage_bps"]
    if order["side"] == "buy":
        amount = int(order["notional_quote_units"])
        spend = amount * 9990 // 10000
        price = p * 10005 * (den + spend * slope) // (10000 * den)
        qty = spend * scale // (price * UNIT)
        fee = amount - spend
        reject |= price * 10000 > previous * (10000 + limit)
    else:
        qty = int(order["qty"])
        value = qty * p * UNIT // scale
        price = max(1, p * 9995 * den // (10000 * (den + value * slope)))
        gross = qty * price * UNIT // scale
        amount = gross * 9990 // 10000
        fee = gross - amount
        reject |= price * 10000 < previous * (10000 - limit)
    reason = "max_slippage" if reject else "zero_amount" if not qty else None
    if reason:
        price = qty = amount = fee = 0
    return dict(symbol=bar["symbol"], client_id=order["client_id"], side=order["side"],
                decided_bar=bar["t"] - HOUR, fill_bar=bar["t"], reason=reason,
                status="rejected" if reason else "filled", qty=str(qty), price=str(price),
                notional_quote_units=str(amount), fee_quote_units=str(fee))


def replay(entry, symbols, rows, warmup=0, failures=(), trace=False):
    scale = {s["symbol"]: 10**(s["price_scale"] + s["qty_scale"]) for s in symbols}
    start = next(iter(rows[0].values()))["t"]
    hello = dict(type="hello", protocol="agent-fun/bars-replay/v1", seed="1",
                 symbols=symbols, bar_interval="1h", first_close_ms=start,
                 caps=CAPS, fees=FEES, latency_bars=1,
                 capital=dict(quote="USDC", quote_scale=6, quote_units=str(START)))
    if warmup:
        hello["warmup_bars"] = warmup
    cash = peak = START
    trades = rejected = drawdown = 0
    positions, orders, replies, ids = {}, [], [], set()
    faults = list(failures)
    exposure = []

    def mark(equity):
        nonlocal peak, drawdown
        peak = max(equity, peak)
        drawdown = max(drawdown, (peak - equity) * 10**9 // peak)

    with subprocess.Popen(["node", str(entry)], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as proc:
        def send(msg):
            proc.stdin.write(json.dumps(msg).encode() + b"\n")
            proc.stdin.flush()

        send(hello)
        for i, row in enumerate(rows):
            fills = []
            for order in orders:
                s = order["symbol"]
                fault = bool(faults and faults[0] == order["side"])
                if fault:
                    faults.pop(0)
                f = execute(order, row[s], scale[s], int(rows[i-1][s]["c"]), reject=fault)
                fills.append(f)
                if f["reason"]:
                    rejected += 1
                    continue
                trades += 1
                amount = int(f["notional_quote_units"])
                if f["side"] == "buy":
                    cash -= amount
                    positions[s] = dict(symbol=s, qty=f["qty"], cost_quote_units=str(amount))
                else:
                    cash += amount
                    amount -= int(positions.pop(s)["cost_quote_units"])
                if trace:
                    print(f'{i:3} {s:9} {f["side"]:4} {amount/UNIT:+9.3f}')
            equity = cash + sum(int(v["qty"]) * int(row[s]["c"]) * UNIT // scale[s]
                                for s, v in positions.items())
            if i >= warmup:
                mark(equity)
                exposure.append(1 - cash / equity)
            t = start + i * HOUR
            assert all(b["t"] == t for b in row.values())
            account = dict(cash_quote_units=str(cash), equity_quote_units=str(equity),
                           positions=[positions[s] for s in sorted(positions)])
            send(dict(type="batch", seq=i, t=t, bars=list(row.values()), fills=fills, account=account))
            replies.append(proc.stdout.readline())
            reply = json.loads(replies[-1])
            assert reply["seq"] == i and reply["type"] == "reply"
            orders = reply["orders"]
            # Fail loudly if a strategy ever exceeds this helper's supported subset.
            assert i >= warmup or not orders
            assert len({o["symbol"] for o in orders}) == len(orders) <= 16
            budget, slots = cash, len(positions)
            for order in orders:
                s = order["symbol"]
                assert s in scale and order["client_id"] not in ids
                ids.add(order["client_id"])
                if order["side"] == "buy":
                    size = int(order["notional_quote_units"])
                    assert s not in positions and UNIT <= size <= equity // 4
                    budget -= size
                    slots += 1
                else:
                    assert order["qty"] == positions[s]["qty"]
            assert budget >= 0 and slots <= 10

        rejected += len(orders)  # after_end
        for s, pos in positions.items():
            close = dict(side="sell", qty=pos["qty"], max_slippage_bps=10000, client_id="_flatten")
            sale = execute(close, rows[-1][s], scale[s], 0, flatten=True)
            proceeds = int(sale["notional_quote_units"])
            cash += proceeds
            if trace:
                print(f'end {s:9} flat {(proceeds-int(pos["cost_quote_units"]))/UNIT:+9.3f}')
        mark(cash)
        send(dict(type="done", seq=len(rows), reason="end_of_data",
                  account=dict(cash_quote_units=str(cash), equity_quote_units=str(cash), positions=[])))
        assert not proc.stdout.read() and proc.wait() == 0
    assert not faults
    return (cash - START, trades, rejected, drawdown, max(exposure)), replies


def synthetic(first, case, warmup):
    rows = []
    prices = {s: int(b["c"]) for s, b in first.items()}
    # Different speeds for leaders and laggards. Keep the SOL pair together.
    rates = dict(FARTCOIN=35, JITOSOL=15, POPCAT=30, RAY=25, SOL=15, WETH=10, WIF=30)
    for i in range(72 + warmup):
        row = {}
        for s, b in first.items():
            p = prices[s]
            rate = 0 if case == "flat" else rates[s]
            if case == "noisy":
                # A correlated oscillation plus a different phase for each leader.
                rate += round(65 * math.sin(1.4*i) + 45 * math.cos(0.7*i + rates[s]))
            if case == "crash" and i >= warmup + 24:
                rate = -900 if i == warmup + 24 else -60
            q = prices[s] = p * (10000 + rate) // 10000
            row[s] = dict(b, t=b["t"] + i * HOUR, o=str(p), c=str(q), h=str(max(p, q)),
                          l=str(min(p, q)), o_depth=b["c_depth"])
        rows.append(row)
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("kit", type=Path)
    parser.add_argument("--trace", action="store_true", help="print dev buy amounts and realized PnL")
    parser.add_argument("--checks", action="store_true", help="also replay 72-hour scenarios")
    args = parser.parse_args()
    symbols, rows = dataset(args.kit)
    baseline = args.kit / "baselines/buy-and-hold/main.ts"

    def compare(name, tape, warm=0, faults=(), omit=None):
        universe = [s for s in symbols if s["symbol"] != omit]
        if omit:
            tape = [{s: b for s, b in row.items() if s != omit} for row in tape]
        for label, entry in (("entry", BOT), ("hold", baseline)):
            if omit and entry == baseline:
                continue
            inputs = (entry, universe, tape, warm, faults if entry == BOT else ())
            result, log = replay(*inputs, trace=args.trace and name == "dev")
            assert (result, log) == replay(*inputs), "replies or metrics changed"
            pnl, count, refused, dd, invested = result
            guard = "pass" if count >= 8 and dd <= 250000000 else "fail"
            print(f"{name:15} {label:5} {pnl/UNIT:+12.6f} USDC  fills={count:2} rejects={refused:2}"
                  f"  DD={dd/1e7:10.7f}%  peak invested={invested:.2%}  {guard}", flush=True)

    compare("dev", rows)
    if args.checks:
        compare("first 72", rows[:72])
        compare("last 72 cold", rows[-72:])
        compare("last 72 warm", rows, len(rows) - 72)
        for case in ("flat", "rally", "noisy", "crash"):
            compare(case, synthetic(rows[0], case, 0))
        for warm in (0, 1, 8, 18, 64, 136):
            compare(f"retries w={warm}", synthetic(rows[0], "flat", warm), warm, ("buy", "sell", "sell"))
        for s in rows[0]:
            compare("omit " + s, rows, omit=s)


if __name__ == "__main__":
    main()
