"""Keep a durable reservation for any call whose final charge is unknown."""

import json
import os
from decimal import Decimal, InvalidOperation
from tempfile import NamedTemporaryFile

from documents import EvaluationError

LEDGER_NAME = "spend-ledger.json"


def guard_git(path):
    resolved = path.resolve()
    if ".git" in resolved.parts:
        raise EvaluationError(f"Output path resolves inside .git: {resolved}")
    return resolved


def write_json(path, value):
    guard_git(path)
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as temp:
        try:
            json.dump(value, temp, ensure_ascii=False, indent=2, allow_nan=False)
            temp.write("\n")
            temp.flush()
            os.fsync(temp.fileno())
            temp.close()
            os.replace(temp.name, path)
            directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            if os.path.exists(temp.name):
                os.unlink(temp.name)


def money(value):
    amount = Decimal(value)
    if not amount.is_finite() or amount < 0:
        raise ValueError("Expected a finite, non-negative dollar amount")
    return amount


class Ledger:
    def __init__(self, directory):
        self.path = directory / LEDGER_NAME
        guard_git(self.path)
        self.entries = []
        if self.path.exists():
            try:
                data = json.loads(self.path.read_text(encoding="utf-8"))
                if data["version"] != 1 or not isinstance(data["entries"], list):
                    raise ValueError("Unsupported ledger format")
                self.entries = data["entries"]
                for entry in self.entries:
                    money(entry["accounted_usd"])
            except (ValueError, KeyError, TypeError, InvalidOperation):
                raise EvaluationError(f"Invalid spend ledger: {self.path}") from None

    @property
    def total(self):
        return sum((money(entry["accounted_usd"]) for entry in self.entries), Decimal("0"))

    def fits(self, estimate, budget):
        return estimate == 0 or self.total + estimate <= budget

    def save(self):
        write_json(self.path, {
            "version": 1, "accounted_usd": str(self.total), "entries": self.entries,
        })

    def reserve(self, arm, case, estimate, budget):
        if not self.fits(estimate, budget):
            return None
        entry = {"arm": arm, "case": case, "estimated_usd": str(estimate),
                 "accounted_usd": str(estimate), "status": "reserved"}
        self.entries.append(entry)
        self.save()
        return entry

    def settle(self, entry, charge):
        if charge is None:
            entry["status"] = "charge_unknown"
        else:
            entry.update(status="settled", accounted_usd=str(charge))
        self.save()
