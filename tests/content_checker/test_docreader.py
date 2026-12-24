from pathlib import Path

from docx import Document
from docx.enum.style import WD_STYLE_TYPE

from inkforge.content_checker.docreader import read_text_metrics, read_text_metrics_multi


def test_read_txt_single_line_is_title_only(tmp_path: Path) -> None:
    path = tmp_path / "article.txt"
    path.write_text("Одне два три чотири.", encoding="utf-8")

    result = read_text_metrics(path)

    assert result.title == "Одне два три чотири."
    assert result.lead == ""
    assert result.body == ""
    assert result.word_count == 4
    assert result.warnings == []


def test_read_txt_two_lines_second_line_is_always_lead(tmp_path: Path) -> None:
    path = tmp_path / "article.txt"
    path.write_text("Короткий заголовок.\nДовший основний текст статті з деталями.", encoding="utf-8")

    result = read_text_metrics(path)

    assert result.title == "Короткий заголовок."
    assert result.lead == "Довший основний текст статті з деталями."
    assert result.body == ""
    assert result.has_lead_paragraph is True


def test_read_txt_three_lines_detects_lead_without_trailing_period(tmp_path: Path) -> None:
    path = tmp_path / "article.txt"
    path.write_text(
        "Заголовок статті\nКороткий лід\nДовший основний текст статті з деталями.",
        encoding="utf-8",
    )

    result = read_text_metrics(path)

    assert result.title == "Заголовок статті"
    assert result.lead == "Короткий лід"
    assert result.body == "Довший основний текст статті з деталями."
    assert result.has_lead_paragraph is True


def test_read_txt_second_line_with_period_is_still_lead(tmp_path: Path) -> None:
    path = tmp_path / "article.txt"
    path.write_text(
        "Заголовок\nКороткий лід.\nТретій рядок тіла.",
        encoding="utf-8",
    )

    result = read_text_metrics(path)

    assert result.title == "Заголовок"
    assert result.lead == "Короткий лід."
    assert result.body == "Третій рядок тіла."


def test_read_docx_detects_title_and_lead_styles(tmp_path: Path) -> None:
    document = Document()
    document.styles.add_style("Заголовок", WD_STYLE_TYPE.PARAGRAPH)
    document.styles.add_style("Vrizka", WD_STYLE_TYPE.PARAGRAPH)

    title = document.add_paragraph("Гучний заголовок")
    title.style = document.styles["Заголовок"]
    lead = document.add_paragraph("Короткий лід-абзац на початку.")
    lead.style = document.styles["Vrizka"]
    document.add_paragraph("Основний текст статті з кількома словами тут.")
    document.add_paragraph("Другий абзац тіла статті.")

    path = tmp_path / "article.docx"
    document.save(str(path))

    result = read_text_metrics(path)

    assert result.title == "Гучний заголовок"
    assert result.lead == "Короткий лід-абзац на початку."
    assert result.body == (
        "Основний текст статті з кількома словами тут.\nДругий абзац тіла статті."
    )
    assert result.has_lead_paragraph is True
    assert result.word_count > 0
    assert result.warnings == []


def test_read_docx_lead_style_without_title_style(tmp_path: Path) -> None:
    document = Document()
    document.styles.add_style("Vrizka", WD_STYLE_TYPE.PARAGRAPH)
    lead = document.add_paragraph("Короткий лід-абзац на початку.")
    lead.style = document.styles["Vrizka"]
    document.add_paragraph("Основний текст статті з кількома словами тут.")
    path = tmp_path / "article.docx"
    document.save(str(path))

    result = read_text_metrics(path)

    assert result.title == ""
    assert result.lead == "Короткий лід-абзац на початку."
    assert result.has_lead_paragraph is True
    assert result.warnings == []


def test_read_docx_without_recognized_styles_uses_positional_fallback(tmp_path: Path) -> None:
    document = Document()
    document.add_paragraph("Звичайний перший абзац без спеціального стилю.")
    document.add_paragraph("Другий абзац, теж без стилю, довший за лід-поріг тому що тіло статті.")
    path = tmp_path / "article.docx"
    document.save(str(path))

    result = read_text_metrics(path)

    assert result.title == "Звичайний перший абзац без спеціального стилю."
    assert result.has_lead_paragraph is True
    assert any("positional fallback" in w for w in result.warnings)


def test_read_text_metrics_missing_file(tmp_path: Path) -> None:
    result = read_text_metrics(tmp_path / "missing.txt")

    assert result.word_count == 0
    assert any("not found" in w for w in result.warnings)


def test_read_text_metrics_unsupported_legacy_doc(tmp_path: Path) -> None:
    path = tmp_path / "article.doc"
    path.write_text("legacy", encoding="utf-8")

    result = read_text_metrics(path)

    assert any("not supported" in w for w in result.warnings)


def test_read_text_metrics_unknown_extension(tmp_path: Path) -> None:
    path = tmp_path / "article.rtf"
    path.write_text("data", encoding="utf-8")

    result = read_text_metrics(path)

    assert any("Unsupported text format" in w for w in result.warnings)


def test_read_txt_multi_splits_two_articles_separated_by_blank_line(tmp_path: Path) -> None:
    path = tmp_path / "article.txt"
    path.write_text(
        "Заголовок першої статті\n"
        "Лід першої статті\n"
        "Тіло першої статті з деталями.\n"
        "\n"
        "Заголовок другої статті\n"
        "Лід другої статті без крапки в кінці\n"
        "Тіло другої статті.",
        encoding="utf-8",
    )

    results = read_text_metrics_multi(path)

    assert len(results) == 2
    assert results[0].title == "Заголовок першої статті"
    assert results[0].lead == "Лід першої статті"
    assert results[0].body == "Тіло першої статті з деталями."
    assert results[1].title == "Заголовок другої статті"
    assert results[1].lead == "Лід другої статті без крапки в кінці"
    assert results[1].body == "Тіло другої статті."


def test_read_txt_multi_two_blank_lines_between_articles_work_the_same(tmp_path: Path) -> None:
    path = tmp_path / "article.txt"
    path.write_text(
        "Заголовок один\nТіло одне.\n\n\nЗаголовок два\nТіло два.",
        encoding="utf-8",
    )

    results = read_text_metrics_multi(path)

    assert len(results) == 2
    assert results[0].title == "Заголовок один"
    assert results[1].title == "Заголовок два"


def test_read_txt_multi_single_article_returns_one_result(tmp_path: Path) -> None:
    path = tmp_path / "article.txt"
    path.write_text(
        "Заголовок\nЛід\nПерший абзац тіла.\nДругий абзац тіла, теж з крапкою.",
        encoding="utf-8",
    )

    results = read_text_metrics_multi(path)

    assert len(results) == 1
    assert results[0].title == "Заголовок"
    assert results[0].lead == "Лід"
    assert results[0].body == "Перший абзац тіла.\nДругий абзац тіла, теж з крапкою."


def test_read_docx_multi_splits_without_recognized_styles(tmp_path: Path) -> None:
    document = Document()
    document.add_paragraph("Заголовок першої")
    document.add_paragraph("Лід першої статті.")
    document.add_paragraph("Тіло першої статті, другий абзац.")
    document.add_paragraph("")
    document.add_paragraph("Заголовок другої")
    document.add_paragraph("Лід другої статті.")
    document.add_paragraph("Тіло другої статті, другий абзац.")
    path = tmp_path / "article.docx"
    document.save(str(path))

    results = read_text_metrics_multi(path)

    assert len(results) == 2
    assert results[0].title == "Заголовок першої"
    assert results[0].lead == "Лід першої статті."
    assert results[0].body == "Тіло першої статті, другий абзац."
    assert results[1].title == "Заголовок другої"
    assert results[1].lead == "Лід другої статті."
    assert results[1].body == "Тіло другої статті, другий абзац."
    assert all(any("positional fallback" in w for w in r.warnings) for r in results)


def test_read_docx_multi_does_not_split_on_bold_subheadline_without_blank_gap(
    tmp_path: Path,
) -> None:
    """Regression test for a real false-positive found in production content:
    a period-less bold subheadline inside the body (no blank line before it)
    must stay part of the same article, not be misread as a new one."""

    document = Document()
    document.add_paragraph("Заголовок статті")
    document.add_paragraph("Перший абзац тіла статті.")
    subheadline = document.add_paragraph()
    run = subheadline.add_run("Чи це підзаголовок без крапки?")
    run.bold = True
    document.add_paragraph("Абзац тіла статті після підзаголовка.")
    path = tmp_path / "article.docx"
    document.save(str(path))

    results = read_text_metrics_multi(path)

    assert len(results) == 1
    assert results[0].title == "Заголовок статті"
    assert "Чи це підзаголовок без крапки?" in results[0].body
    assert "Абзац тіла статті після підзаголовка." in results[0].body


def test_read_docx_multi_does_not_split_on_question_mark_after_blank_gap(
    tmp_path: Path,
) -> None:
    """Regression test for a real production bug: a short dialogue/rhetorical
    line ending in "?" (a complete sentence, e.g. "– А груші?"), preceded by
    a blank line, was being misdetected as a new article's title because
    only a trailing period was recognized as "this is body text" -- now any
    sentence-ending punctuation (., !, ?, …) must count, so this line stays
    an interior part of the same article's body."""

    document = Document()
    document.add_paragraph("Заголовок статті")
    document.add_paragraph("Частину сусідці віддала, зварила варення.")
    document.add_paragraph("")
    document.add_paragraph("– А груші?")
    document.add_paragraph("Онук любить, щоразу клала йому повні кишені.")
    path = tmp_path / "article.docx"
    document.save(str(path))

    results = read_text_metrics_multi(path)

    assert len(results) == 1
    assert results[0].title == "Заголовок статті"
    assert "– А груші?" in results[0].body
    assert "Онук любить, щоразу клала йому повні кишені." in results[0].body
    assert results[0].subheading_indices == []


def test_read_txt_multi_does_not_split_without_blank_gap(tmp_path: Path) -> None:
    path = tmp_path / "article.txt"
    path.write_text(
        "Заголовок статті\nПерший абзац тіла.\nЦе підзаголовок без крапки\nДругий абзац тіла.",
        encoding="utf-8",
    )

    results = read_text_metrics_multi(path)

    assert len(results) == 1
    assert results[0].title == "Заголовок статті"


def test_read_txt_interior_period_less_paragraph_is_tagged_subheading(tmp_path: Path) -> None:
    path = tmp_path / "article.txt"
    path.write_text(
        "Заголовок статті\n"
        "Лід статті.\n"
        "Перший абзац тіла.\n"
        "Це підзаголовок без крапки\n"
        "Другий абзац тіла.",
        encoding="utf-8",
    )

    result = read_text_metrics(path)

    assert result.title == "Заголовок статті"
    assert result.lead == "Лід статті."
    body_paragraphs = result.body.split("\n")
    assert body_paragraphs == [
        "Перший абзац тіла.",
        "Це підзаголовок без крапки",
        "Другий абзац тіла.",
    ]
    assert result.subheading_indices == [1]


def test_read_txt_multiple_interior_subheadings_in_one_article(tmp_path: Path) -> None:
    path = tmp_path / "article.txt"
    path.write_text(
        "Заголовок статті\n"
        "Лід статті.\n"
        "Перший абзац тіла.\n"
        "Перший підзаголовок\n"
        "Другий абзац тіла.\n"
        "Другий підзаголовок\n"
        "Третій абзац тіла.",
        encoding="utf-8",
    )

    result = read_text_metrics(path)

    assert result.subheading_indices == [1, 3]


def test_read_docx_without_recognized_styles_detects_subheadings(tmp_path: Path) -> None:
    document = Document()
    document.add_paragraph("Заголовок статті")
    document.add_paragraph("Лід статті.")
    document.add_paragraph("Перший абзац тіла.")
    document.add_paragraph("Підзаголовок без крапки")
    document.add_paragraph("Другий абзац тіла.")
    path = tmp_path / "article.docx"
    document.save(str(path))

    result = read_text_metrics(path)

    assert result.title == "Заголовок статті"
    assert result.lead == "Лід статті."
    assert result.subheading_indices == [1]


def test_read_docx_named_styles_detects_subheadings(tmp_path: Path) -> None:
    document = Document()
    document.styles.add_style("Заголовок", WD_STYLE_TYPE.PARAGRAPH)
    document.styles.add_style("Vrizka", WD_STYLE_TYPE.PARAGRAPH)

    title = document.add_paragraph("Гучний заголовок")
    title.style = document.styles["Заголовок"]
    lead = document.add_paragraph("Короткий лід-абзац на початку.")
    lead.style = document.styles["Vrizka"]
    document.add_paragraph("Перший абзац тіла статті.")
    document.add_paragraph("Підзаголовок без крапки")
    document.add_paragraph("Другий абзац тіла статті.")

    path = tmp_path / "article.docx"
    document.save(str(path))

    result = read_text_metrics(path)

    assert result.title == "Гучний заголовок"
    assert result.lead == "Короткий лід-абзац на початку."
    assert result.subheading_indices == [1]


def test_read_docx_embedded_manual_line_breaks_are_normalized(tmp_path: Path) -> None:
    """Regression test: Word manual line breaks (Shift+Enter) inside a single
    paragraph must not leak raw \\r/\\n/\\v characters into the parsed text --
    these previously caused partial-headline styling bugs when the whole
    paragraph was later written into one InDesign paragraph."""
    document = Document()
    title = document.add_paragraph()
    run1 = title.add_run("Прогноз магнітних бур")
    run1.add_break()
    title.add_run("на наступний тиждень")
    document.add_paragraph("Лід статті.")
    document.add_paragraph("Тіло статті.")
    path = tmp_path / "article.docx"
    document.save(str(path))

    result = read_text_metrics(path)

    assert result.title == "Прогноз магнітних бур на наступний тиждень"
    assert "\r" not in result.title
    assert "\v" not in result.title
    assert "\n" not in result.title


def test_line_introducing_dialogue_is_not_a_subheading(tmp_path: Path) -> None:
    path = tmp_path / "article.txt"
    path.write_text(
        "Заголовок\nЛід.\nПідзаголовок\nВона поправила йому комір:\n– Приїхали.\n",
        encoding="utf-8",
    )

    (article,) = read_text_metrics_multi(path)

    assert article.subheading_indices == [0]
