"""Snapshot each PDF once so all arms use the same source bytes."""

import hashlib
import re
import subprocess
from dataclasses import dataclass
from pathlib import Path

PDF_MAX_BYTES = 4 * 1024 * 1024
PDF_MAX_PAGES = 4


class EvaluationError(Exception):
    pass


@dataclass(frozen=True)
class Document:
    case: str
    path: Path
    pdf_sha256: str
    pages: int
    text: str
    native_pdf: bytes | None

    def provenance(self):
        return {
            "case": self.case,
            "pdf": str(self.path),
            "pdf_sha256": self.pdf_sha256,
            "pages": self.pages,
            "text_sha256": hashlib.sha256(self.text.encode("utf-8")).hexdigest(),
        }


def poppler(command, pdf, path):
    try:
        result = subprocess.run(command, input=pdf, capture_output=True, check=True, timeout=60)
        return result.stdout.decode("utf-8")
    except (OSError, subprocess.SubprocessError, UnicodeError) as error:
        raise EvaluationError(f"{command[0]} failed for {path} ({type(error).__name__})") from None


def read_document(case, path, native):
    path = path.resolve()
    with path.open("rb") as source:
        pdf = source.read(PDF_MAX_BYTES + 1) if native else source.read()
    if native and len(pdf) > PDF_MAX_BYTES:
        raise EvaluationError(f"Native PDF exceeds 4 MiB: {path}")
    info = poppler(["pdfinfo", "-"], pdf, path)
    page_count = re.search(r"^Pages:\s+([0-9]+)$", info, re.MULTILINE)
    if not page_count or int(page_count[1]) < 1:
        raise EvaluationError(f"pdfinfo reported no pages for {path}")
    pages = int(page_count[1])
    if native and pages > PDF_MAX_PAGES:
        raise EvaluationError(f"Native PDF exceeds 4 pages ({pages}): {path}")
    text = poppler(["pdftotext", "-layout", "-enc", "UTF-8", "-", "-"], pdf, path)
    return Document(case, path, hashlib.sha256(pdf).hexdigest(), pages, text, pdf if native else None)
