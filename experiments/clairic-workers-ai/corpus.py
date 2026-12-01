"""Evaluation labels, deliberately kept outside request construction."""

from dataclasses import dataclass


@dataclass(frozen=True)
class Deadline:
    course_name: str
    assessment_name: str
    due_date: str
    due_time: str | None
    page: int
    printed_deadline: str


# The four negatives have no in-scope deadline record, including the TBA syllabus.
EXPECTED = {
    "en-syllabus-table-2p": Deadline(
        "Reliable Web Services", "Recovery Portfolio", "2026-12-03", "23:59", 2,
        "December 3, 2026 (23:59",
    ),
    "en-syllabus-amendment-3p": Deadline(
        "Digital Field Methods", "Archive Audit", "2026-11-25", "18:30", 3,
        "Nov 25, 2026 6:30 PM",
    ),
    "en-syllabus-prose-4p": Deadline(
        "Urban Water Governance", "Catchment Policy Memo", "2026-12-11", "14:30", 4,
        "14:30 on 11 Dec 2026",
    ),
    "pt-ementa-tabela-2p": Deadline(
        "Sistemas Distribuídos", "Relatório de Replicação", "2026-12-10", "18:30", 2,
        "10 de dezembro de 2026, às 18h30",
    ),
    "pt-ementa-retificacao-3p": Deadline(
        "Ética em Dados Aplicada", "Parecer de Impacto", "2026-12-04", "19:00", 3,
        "04/12/2026 às 19h00",
    ),
    "pt-ementa-sem-hora-2p": Deadline(
        "Cálculo Numérico", "Estudo de Convergência", "2026-12-15", None, 2,
        "15 de dezembro de 2026",
    ),
    "neg-en-community-flyer": None,
    "neg-en-library-receipt": None,
    "neg-pt-aviso-evento": None,
    "neg-pt-ementa-sem-prazos": None,
}
