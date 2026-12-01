"""Reproducible, text-layer PDF fixtures using the standard PDF fonts."""

from pathlib import Path
from tempfile import NamedTemporaryFile
from textwrap import wrap


def literal(text):
    return (text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
            .encode("cp1252"))


class Page:
    def __init__(self, kicker, title, subtitle, *, width=612, height=792, banner=False):
        self.commands = []
        self.width = width
        self.height = height
        self.y = height - 50
        if banner:
            self.commands.append(f"q 0.89 0.93 0.95 rg 40 {height - 126} {width - 80} 104 re f Q".encode())
        self.line(kicker, size=10, bold=True)
        self.y -= 11
        self.line(title, size=23, bold=True)
        self.line(subtitle, size=11)
        self.y -= 19

    def text(self, text, x, y, size, bold):
        font = "F2" if bold else "F1"
        self.commands.append(
            f"BT /{font} {size} Tf 1 0 0 1 {x} {y} Tm (".encode()
            + literal(text) + b") Tj ET"
        )

    def line(self, text, size=11, bold=False):
        self.text(text, 56, self.y, size, bold)
        self.y -= size + 6

    def paragraph(self, text):
        columns = (self.width - 112) * 88 // 500
        for line in wrap(text, width=columns, break_long_words=False, break_on_hyphens=False):
            self.line(line)
        self.y -= 9

    def section(self, title, *paragraphs):
        self.line(title, size=13, bold=True)
        for paragraph in paragraphs:
            self.paragraph(paragraph)

    def table(self, rows):
        for index, (item, date) in enumerate(rows):
            shade = "0.90" if index == 0 else "0.96" if index % 2 == 0 else "1"
            self.commands.append(f"q {shade} g 53 {self.y - 6} {self.width - 106} 23 re f Q".encode())
            self.text(item, 60, self.y, 11, index == 0)
            self.text(date, self.width * 293 // 612, self.y, 11, index == 0)
            self.y -= 23
        self.y -= 16

    def stream(self, page, total):
        if self.y < 54:
            raise ValueError("Fixture content overlaps the footer")
        self.text(f"{page} / {total}", self.width - 86, 39, 9, False)
        return b"\n".join(self.commands)


def pdf(pages):
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
    ]
    kids = []
    for index, page in enumerate(pages, 1):
        page_id = len(objects) + 1
        kids.append(f"{page_id} 0 R")
        objects.append(
            (f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {page.width} {page.height}] "
             f"/Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> "
             f"/Contents {page_id + 1} 0 R >>").encode()
        )
        stream = page.stream(index, len(pages))
        objects.append(f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream")
    objects[1] = f"<< /Type /Pages /Kids [{' '.join(kids)}] /Count {len(kids)} >>".encode()

    data = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for index, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data.extend(f"{index} 0 obj\n".encode() + obj + b"\nendobj\n")
    start = len(data)
    data.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode())
    for offset in offsets[1:]:
        data.extend(f"{offset:010d} 00000 n \n".encode())
    data.extend(f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF\n".encode())
    return data


def en_table():
    intro = Page("HARBOR INSTITUTE  /  CS 342", "Course syllabus", "Autumn 2026 | Section B")
    intro.line("Course: Reliable Web Services", bold=True)
    intro.section("What we study",
                  "We diagnose service outages from traces, propose a recovery plan, and defend "
                  "its assumptions in a peer review. Most labs use a three-node teaching cluster.",
                  "Lab check-in begins September 10, 2026 at 09:00. The cluster is reserved on "
                  "Thursday mornings, so use the practice environment for additional runs.")
    intro.section("How we work",
                  "Keep a brief incident log as you go. Submit your own analysis, and credit "
                  "your group for any traces or diagrams it helped produce.")
    schedule = Page("CS 342  /  ASSESSMENT CALENDAR", "Milestones and submission", "Dates shown in campus local time")
    schedule.paragraph("Only graded submissions in this schedule count toward the final mark. "
                       "Bring the intake form to the rehearsal if you want written feedback.")
    schedule.table([
        ("Milestone", "Date and time"),
        ("Optional clinic", "Thursday, November 19, 2026 (15:00)"),
        ("Portfolio rehearsal", "Friday, November 27, 2026 (16:00)"),
        ("Assessment: Recovery Portfolio", "Thursday, December 3, 2026 (23:59)"),
        ("Feedback released", "Friday, December 11, 2026 (12:00)"),
    ])
    schedule.section("Submission format", "Upload one PDF containing the incident timeline, "
                     "your recovery plan and a short account of how the revised design was tested.")
    return [intro, schedule]


def en_amendment():
    intro = Page("NORTH QUAY COLLEGE  /  INF 218", "Field Methods", "Course syllabus | Fall 2026")
    intro.line("Course: Digital Field Methods", bold=True)
    intro.section("Coursework",
                  "We evaluate the coverage of a community archive through a small, documented "
                  "sample. The archive visit on Nov 6, 2026 at 10:00 AM is optional.")
    intro.line("Assessment: Archive Audit", bold=True)
    intro.line("Tentative submission deadline: Nov 18, 2026 5:00 PM")
    intro.paragraph("The date on this page was set before archive staff confirmed student access. "
                    "Changes will be issued as signed addenda to this syllabus.")
    brief = Page("INF 218  /  COURSEWORK", "Audit brief", "Use the same sample throughout your report")
    brief.section("Field notes",
                  "Use the reading-room copy of the accession list to draw your sample. "
                  "Record gaps before you ask staff about collections that might fill them.",
                  "In the discussion, distinguish material that was never accessioned from "
                  "material that was accessioned but is currently under restriction.")
    brief.section("Feedback window",
                  "Your draft can be discussed on Nov 12, 2026 at 2:00 PM. Bring two questions "
                  "and a copy of your sampling memo. This meeting carries no grade.")
    addendum = Page("NORTH QUAY COLLEGE  /  INF 218", "Official addendum", "Issued Nov 9, 2026 | Registrar copy")
    addendum.paragraph("The reading room closes for building work in the week originally "
                       "scheduled for the audit. This signed addendum supersedes the provisional deadline on page 1.")
    addendum.line("Archive Audit revised submission deadline: Nov 25, 2026 6:30 PM", bold=True)
    addendum.section("Approval", "Approved by the department convenor. The rubric and submission "
                     "channel remain in force. The reading-room orientation moves to Nov 13, 2026 at 9:00 AM.")
    return [intro, brief, addendum]


def en_prose():
    intro = Page("COLLEGE OF THE TIDELANDS  /  POL 306", "Course syllabus", "Semester 2 | Seminar and practical")
    intro.line("Course: Urban Water Governance", bold=True)
    intro.section("Purpose",
                  "The seminar follows a municipal drainage decision from its technical "
                  "brief through committee hearings and the first maintenance cycle. "
                  "We read the proposed design alongside the public submissions.",
                  "The first seminar meets on 6 Oct 2026 at 13:30. Bring a marked copy of "
                  "the catchment map. We will agree teams after the mapping exercise.")
    intro.section("Assessment",
                  "A single written assessment brings the course material together. "
                  "Weekly questions prepare you for that assessment and do not receive "
                  "a separate mark. See the final page for the submission arrangements.")
    readings = Page("POL 306  /  SEMINAR GUIDE", "Reading the record", "Weeks 2 through 6")
    readings.section("Reading order",
                     "Start with the original budget narrative, then mark every claim about "
                     "demand or flood frequency whose evidence is absent from the appendix. "
                     "The minutes tell you which claims were repeated in committee.",
                     "For each case log the original author, the audience, and the setting. "
                     "Two authors can use the same phrase while referring to very different "
                     "service standards. When in doubt record both plausible interpretations.",
                     "On 17 Nov 2026 at 13:30 we will compare the selected budget amendments. "
                     "The workshop is an opportunity to ask questions about the records.")
    practice = Page("POL 306  /  PRACTICAL GUIDE", "Checking an argument", "Weeks 7 through 10")
    practice.section("Working with competing claims",
                     "Read the residents' account before comparing it to the service log. "
                     "A repair visit can matter to the service team even when it does not "
                     "resolve the flooding residents reported. Identify the unit of observation.",
                     "The strongest arguments state what could overturn them. If you are "
                     "expecting better evidence from a distributed maintenance record, "
                     "explain which months or neighbourhoods it should cover.",
                     "Discuss your draft with a peer and ask them to circle every claim "
                     "that appears to rest on an unstated assumption. Cite relevant passages "
                     "from the case files using the page numbers printed on the originals.")
    submit = Page("POL 306  /  FINAL SUBMISSION", "From argument to decision", "Instructions for the final fortnight")
    submit.line("Assessment: Catchment Policy Memo", bold=True)
    submit.paragraph("Use the first paragraph to state the decision and why it belongs with "
                     "the party you have identified. In the following sections distinguish the "
                     "service failures themselves from disagreements about the service target. "
                     "Provide a practical way to test whether your proposal helped.")
    submit.paragraph("The upload deadline for the memo is 14:30 on 11 Dec 2026. The portal "
                     "opens earlier so students can test whether their footnotes render.")
    submit.paragraph("You may ask formatting questions during the drop-in session on 8 Dec "
                     "2026 at 10:30. The instructor will post general answers afterwards.")
    return [intro, readings, practice, submit]


def pt_table():
    intro = Page("INSTITUTO COSTEIRO  /  CMP 318", "Ementa da disciplina", "2º semestre de 2026 | Turma N")
    intro.line("Disciplina: Sistemas Distribuídos", bold=True)
    intro.section("Objetivos",
                  "Analisar os efeitos de falhas parciais em aplicações distribuídas. As aulas "
                  "práticas alternam ensaios de replicação e exercícios de diagnóstico.",
                  "A abertura do ambiente de laboratório será em 3 de setembro de 2026, às "
                  "19h00. Traga o roteiro impresso para anotar os parâmetros de cada ensaio.")
    intro.section("Política de colaboração",
                  "As medições podem ser feitas em dupla. Cada estudante escreve a própria "
                  "análise e identifica a origem dos dados em uma nota metodológica.")
    schedule = Page("CMP 318  /  CALENDÁRIO", "Atividades e entregas", "Horário local do campus")
    schedule.table([
        ("Atividade", "Data e hora"),
        ("Plantão de dúvidas", "26 de novembro de 2026, às 18h30"),
        ("Avaliação: Relatório de Replicação", "10 de dezembro de 2026, às 18h30"),
        ("Devolutiva coletiva", "17 de dezembro de 2026, às 20h00"),
    ])
    schedule.section("Relatório", "Inclua a configuração do ensaio e o registro das falhas. "
                     "Envie os gráficos em escala legível junto com a discussão das limitações.")
    return [intro, schedule]


def pt_amendment():
    intro = Page("CENTRO UNIVERSITÁRIO DO VALE  /  DAD 204", "Ementa da disciplina", "Oferta de 2026.2 | Vespertino")
    intro.line("Disciplina: Ética em Dados Aplicada", bold=True)
    intro.section("Estudos de caso",
                  "A turma compara as justificativas de duas políticas de acesso a dados "
                  "públicos e discute como registrar objeções sem expor os participantes.")
    intro.line("Avaliação: Parecer de Impacto", bold=True)
    intro.line("Prazo provisório de entrega: 20/11/2026 às 17:00")
    intro.paragraph("Consulte as notas da coordenação para confirmar a data antes do envio.")
    rubric = Page("DAD 204  /  CRITÉRIOS", "Orientações para o parecer", "Componente individual")
    rubric.section("Justificativas e fontes",
                   "Descreva a finalidade da coleta antes de avaliar a proporcionalidade. "
                   "Uma declaração de transparência não substitui a indicação da finalidade.",
                   "Na análise das fontes, diferencie o relato de exclusão do efeito "
                   "observado numa medição. Os dois registros podem orientar a recomendação.",
                   "A roda de conversa de 13/11/2026 às 15h00 é preparatória. "
                   "Traga um trecho do caso que ajude a esclarecer o seu argumento.")
    notice = Page("COORDENAÇÃO DE GRADUAÇÃO  /  DAD 204", "Retificação", "Publicada em 09/11/2026")
    notice.paragraph("Por ajuste no calendário da secretaria, a data provisória da primeira "
                     "página fica revogada. Vale o prazo abaixo para todas as turmas.")
    notice.line("Parecer de Impacto - prazo final de entrega: 04/12/2026 às 19h00", bold=True)
    notice.section("Vigência", "A coordenação confirma a mudança de data. Os critérios de análise "
                   "e o procedimento para protocolo permanecem os mesmos.")
    return [intro, rubric, notice]


def pt_no_time():
    intro = Page("ESCOLA SUPERIOR DA SERRA  /  MAT 229", "Ementa da disciplina", "2026.2 | Plano de ensino")
    intro.line("Disciplina: Cálculo Numérico", bold=True)
    intro.section("Resultados de aprendizagem",
                  "Estimar erros de arredondamento e truncamento. Comparar métodos "
                  "iterativos usando o mesmo problema inicial e justificar a escolha "
                  "da tolerância em cada simulação.",
                  "A monitoria presencial ocorre às 16h00 nas quintas-feiras. "
                  "O encontro de 19 de novembro de 2026 será dedicado às dúvidas sobre matrizes.")
    submit = Page("MAT 229  /  TRABALHO INDIVIDUAL", "Relato de convergência", "Roteiro de entrega")
    submit.line("Avaliação: Estudo de Convergência", bold=True)
    submit.paragraph("O relatório deve conter uma tabela de resíduos e uma discussão sobre "
                     "o efeito da tolerância. Anexe os dados de entrada usados na análise.")
    submit.line("Prazo de entrega do estudo: 15 de dezembro de 2026", bold=True)
    submit.paragraph("A devolutiva ficará disponível em 22 de dezembro de 2026. "
                     "Quem precisar de revisão pode procurar a monitoria de janeiro.")
    return [intro, submit]


def en_flyer():
    page = Page("CAMPUS COMPUTING SOCIETY  /  OPEN TO THE COMMUNITY", "Build Night Hackathon",
                "A weekend of repairs, experiments and demos", banner=True)
    page.section("Bring a project or join a team",
                 "Meet at the bicycle racks outside Moss Hall. We have spare keyboards "
                 "and a quiet room for anyone who needs one. Families are welcome at the demos.")
    page.line("Event: Saturday, November 21, 2026 (09:00)", bold=True)
    page.line("RSVP deadline: November 17, 2026 at 5:00 PM")
    page.paragraph("Register with the Computing Society desk to reserve a lunch ticket. "
                   "There is no course credit for participating.")
    return [page]


def en_receipt():
    page = Page("NORTH QUAY COLLEGE LIBRARY", "Loan checkout receipt", "Counter 03 | Receipt NQ-417",
                width=432, height=402)
    page.table([
        ("Transaction", "Local time"),
        ("Checked out", "November 30, 2026 at 10:14 AM"),
        ("Return due", "December 14, 2026 at 8:00 PM"),
    ])
    page.line("Item: Field Guide to Digital Collections", bold=True)
    page.paragraph("Use the west entrance book drop after the counter closes. The return "
                   "date replaces the one on your prior renewal receipt.")
    return [page]


def pt_event():
    page = Page("MUSEU MUNICIPAL  /  DIVULGAÇÃO CIENTÍFICA", "Palestra aberta", "Rios urbanos, memória e saneamento")
    page.section("Conversa com a comunidade",
                 "A pesquisadora convidada apresenta fotografias de acervos públicos "
                 "e comenta a relação entre as enchentes e a ocupação dos bairros.")
    page.line("Palestra: 10 de dezembro de 2026, às 18h30", bold=True)
    page.line("Prazo de inscrição: 04/12/2026 às 19h00")
    page.paragraph("Entrada gratuita pelo portão lateral. A inscrição antecipada "
                   "ajuda a equipe a organizar os lugares reservados.")
    return [page]


def pt_tba():
    page = Page("FACULDADE DE FORMAÇÃO DOCENTE  /  EDU 112", "Ementa da disciplina", "Versão preliminar | 2026.2")
    page.line("Disciplina: Práticas de Observação", bold=True)
    page.section("Calendário letivo",
                 "O semestre vai de 10/08/2026 a 18/12/2026. As aulas são às 19h00 "
                 "às terças-feiras no bloco de formação. Visitas serão combinadas em sala.")
    page.section("Avaliações",
                 "Estão previstos um diário de campo e uma apresentação em grupo. "
                 "As datas de entrega e apresentação estão a definir (TBA). "
                 "A coordenação divulgará os prazos depois de confirmar as visitas.")
    return [page]


FIXTURES = {
    "en-syllabus-table-2p": en_table,
    "en-syllabus-amendment-3p": en_amendment,
    "en-syllabus-prose-4p": en_prose,
    "pt-ementa-tabela-2p": pt_table,
    "pt-ementa-retificacao-3p": pt_amendment,
    "pt-ementa-sem-hora-2p": pt_no_time,
    "neg-en-community-flyer": en_flyer,
    "neg-en-library-receipt": en_receipt,
    "neg-pt-aviso-evento": pt_event,
    "neg-pt-ementa-sem-prazos": pt_tba,
}


def generate_pdfs(directory: Path, cases=FIXTURES):
    directory.mkdir(parents=True, exist_ok=True)
    for case in cases:
        path = directory / f"{case}.pdf"
        # Replace the directory entry so a previous file cannot redirect a write.
        with NamedTemporaryFile(dir=directory, delete=False) as temp:
            temporary = Path(temp.name)
            try:
                temp.write(pdf(FIXTURES[case]()))
                temp.close()
                temporary.replace(path)
            finally:
                temporary.unlink(missing_ok=True)
