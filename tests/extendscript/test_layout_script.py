"""Run inkforge_layout.jsx itself, against the fake InDesign in fake_indesign.js.

The template pages mirror how real MIF pages are built (docs/architecture.md):
a whole article usually lives in ONE frame, formatted with local overrides on
top of the paragraph styles.
"""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest

SCRIPT = Path(__file__).parents[2] / "extendscript" / "inkforge_layout.jsx"
FAKE_INDESIGN = Path(__file__).with_name("fake_indesign.js")
NODE = shutil.which("node")

pytestmark = pytest.mark.skipif(NODE is None, reason="needs Node.js to run the layout script")

STYLES = {
    "ZAG": {"pointSize": 24, "horizontalScale": 70},
    "Zag_small": {"pointSize": 18, "horizontalScale": 70},
    "Vriz": {"pointSize": 10, "fontStyle": "Bold Italic"},
    "Text": {"pointSize": 8.5},
    "Pidzag": {"pointSize": 18, "fontStyle": "Narrow", "capitalization": "AllCaps"},
}
ROLES = {
    "headline": "ZAG",
    "subheadline": "Pidzag",
    "lead_intro": "Vriz",
    "body": "Text",
    "kicker_or_page_badge": "Zag_small",
}
BODY = {"pointSize": 9, "fontStyle": "Narrow", "horizontalScale": 98}
SUBHEAD = {"pointSize": 9, "fontStyle": "Narrow Bold", "capitalization": "AllCaps"}


def _para(style: str, text: str, **fmt: Any) -> dict[str, Any]:
    return {"style": style, "runs": [{"text": text, **fmt}]}


def _headline(style: str = "ZAG", text: str = "Старий заголовок", **fmt: Any) -> dict[str, Any]:
    para = _para(style, text, **{"horizontalScale": 85, **fmt})
    para["overrides"] = {"spanColumnType": "SpanColumns"}
    return para


OLD_LEAD = _para("Vriz", "Старий лід.", horizontalScale=97)
OLD_BODY = _para("Text", "Старе тіло статті, досить довге.", **BODY)
OLD_SUBHEAD = _para("Text", "Старий підзаголовок", **SUBHEAD)


def _article(slug: str = "nova", order: int = 1, **fields: Any) -> dict[str, Any]:
    return {
        "order": order,
        "sub_order": 0,
        "slug": slug,
        "title": "Новий заголовок, помітно довший за старий",
        "lead": "Новий лід.",
        "body": "Перший абзац.\nПідзаголовок\nДругий абзац.",
        "subheading_indices": [1],
        "image_path": None,
        "role": "",
        **fields,
    }


def _run(
    tmp_path: Path,
    page: dict[str, Any],
    stories: dict[str, Any],
    articles: list[dict[str, Any]],
    **plan: Any,
) -> dict[str, Any]:
    status = plan.pop("status", "planned")
    doc_path = tmp_path / "doc.json"
    plan_path = tmp_path / "plan.json"
    doc_path.write_text(
        json.dumps({"styles": STYLES, "pages": [page], "stories": stories}), encoding="utf-8"
    )
    full_plan = {
        "newspaper_id": "mif",
        "paragraph_style_roles": ROLES,
        "inline_headline_min_point_size": 12,
        "min_horizontal_scale": 97,
        "max_horizontal_scale": 102,
        "pages": [{"page": 1, "status": status, "articles": articles}],
        **plan,
    }
    plan_path.write_text(json.dumps(full_plan), encoding="utf-8")
    result = subprocess.run(
        [NODE, str(FAKE_INDESIGN), str(SCRIPT), str(doc_path), str(plan_path)],
        capture_output=True,
        encoding="utf-8",
        timeout=60,
    )
    assert result.returncode == 0, result.stderr
    return json.loads(result.stdout)


def _frame(frame_id: int, story: str, top: int, bottom: int = 700, **extra: Any) -> dict[str, Any]:
    return {"id": frame_id, "story": story, "bounds": [top, 20, bottom, 500], **extra}


def _texts(story: list[dict[str, Any]]) -> list[str]:
    return ["".join(run["text"] for run in para["runs"]) for para in story]


NEW_TEXTS = [
    "Новий заголовок, помітно довший за старий",
    "Новий лід.",
    "Перший абзац.",
    "Підзаголовок",
    "Другий абзац.",
]


@pytest.mark.parametrize(
    "headline",
    [_headline("ZAG"), _headline("Zag_small"), _headline("Text", pointSize=20)],
    ids=["headline-style", "kicker-style", "body-style-with-large-type"],
)
def test_article_in_one_frame_is_replaced_whole(tmp_path: Path, headline: dict[str, Any]) -> None:
    out = _run(
        tmp_path,
        {"textFrames": [_frame(1, "s", 60)]},
        {"s": [headline, OLD_LEAD, OLD_BODY, OLD_SUBHEAD, OLD_BODY]},
        [_article()],
    )

    assert _texts(out["stories"]["s"]) == NEW_TEXTS


def test_each_part_takes_the_templates_own_formatting(tmp_path: Path) -> None:
    out = _run(
        tmp_path,
        {"textFrames": [_frame(1, "s", 60)]},
        {"s": [_headline(), OLD_LEAD, OLD_BODY, OLD_SUBHEAD, OLD_BODY]},
        [_article()],
    )

    title, lead, body, subhead, last = out["stories"]["s"]
    # One run per paragraph: nothing is left at the old character positions.
    assert [len(p["runs"]) for p in out["stories"]["s"]] == [1] * 5
    assert (title["style"], title["runs"][0]["horizontalScale"]) == ("ZAG", 85)
    assert title["spanColumnType"] == "SpanColumns"
    assert (lead["style"], lead["runs"][0]["fontStyle"]) == ("Vriz", "Bold Italic")
    for para in (body, last):
        assert para["style"] == "Text"
        assert para["runs"][0].items() >= BODY.items()
        assert "spanColumnType" not in para
    assert subhead["style"] == "Text"
    assert subhead["runs"][0].items() >= SUBHEAD.items()


def test_lead_looks_like_body_when_the_frame_never_had_a_lead(tmp_path: Path) -> None:
    out = _run(
        tmp_path,
        {"textFrames": [_frame(1, "s", 60)]},
        {"s": [_headline("Zag_small"), OLD_BODY]},
        [_article()],
    )

    lead = out["stories"]["s"][1]
    assert lead["style"] == "Text"
    assert lead["runs"][0].items() >= BODY.items()


def test_subheading_format_is_borrowed_from_another_article(tmp_path: Path) -> None:
    out = _run(
        tmp_path,
        {"textFrames": [_frame(1, "a", 60, 300), _frame(2, "b", 320)]},
        {"a": [_headline(), OLD_BODY], "b": [_headline(), OLD_BODY, OLD_SUBHEAD, OLD_BODY]},
        [_article("a", 1), _article("b", 2)],
    )

    assert out["stories"]["a"][3]["runs"][0].items() >= SUBHEAD.items()


def test_headline_frame_with_separate_text_frame(tmp_path: Path) -> None:
    out = _run(
        tmp_path,
        {"textFrames": [_frame(1, "h", 60, 80), _frame(2, "t", 90)]},
        {"h": [_headline()], "t": [OLD_LEAD, OLD_BODY, OLD_BODY]},
        [_article()],
    )

    assert _texts(out["stories"]["h"]) == NEW_TEXTS[:1]
    assert _texts(out["stories"]["t"]) == NEW_TEXTS[1:]


def test_separate_headline_lead_and_body_frames(tmp_path: Path) -> None:
    out = _run(
        tmp_path,
        {"textFrames": [_frame(1, "h", 60, 80), _frame(2, "l", 90, 120), _frame(3, "b", 130)]},
        {"h": [_headline()], "l": [OLD_LEAD], "b": [OLD_BODY, OLD_BODY]},
        [_article()],
    )

    assert _texts(out["stories"]["l"]) == NEW_TEXTS[1:2]
    assert _texts(out["stories"]["b"]) == NEW_TEXTS[2:]


def test_page_is_untouched_when_article_count_differs(tmp_path: Path) -> None:
    stories = {
        "a": [_headline(), OLD_BODY],
        # Used to go unrecognised, so the page looked like it had one article.
        "b": [_headline("Text", pointSize=19), OLD_BODY],
    }
    page = {
        "textFrames": [_frame(1, "a", 60, 300), _frame(2, "b", 320)],
        "photos": [{"id": 9, "bounds": [100, 20, 200, 200], "link": "old.jpg"}],
    }

    out = _run(tmp_path, page, stories, [_article(image_path="new.jpg")])

    assert _texts(out["stories"]["a"]) == _texts(stories["a"])
    assert _texts(out["stories"]["b"]) == _texts(stories["b"])
    assert out["links"] == {"9": "old.jpg"}
    assert "місць під статті в шаблоні: 2, статей у номері: 1" in out["log"]


def test_page_is_untouched_when_one_article_has_nowhere_to_go(tmp_path: Path) -> None:
    stories = {"a": [_headline(), OLD_BODY], "b": [_headline()]}

    out = _run(
        tmp_path,
        {"textFrames": [_frame(1, "a", 60, 300), _frame(2, "b", 320)]},
        stories,
        [_article("a", 1), _article("b", 2)],
    )

    assert _texts(out["stories"]["a"]) == _texts(stories["a"])
    assert "немає фрейму для тексту статті 'b'" in out["log"]


def test_section_label_and_page_number_are_not_articles(tmp_path: Path) -> None:
    out = _run(
        tmp_path,
        {"textFrames": [_frame(1, "n", 30, 45), _frame(2, "r", 31, 46), _frame(3, "s", 60)]},
        {
            "n": [_para("Zag_small", "3")],
            "r": [_para("Zag_small", "езотерика")],
            "s": [_headline(), OLD_BODY],
        },
        [_article()],
    )

    assert _texts(out["stories"]["n"]) == ["3"]
    assert _texts(out["stories"]["r"]) == ["езотерика"]
    assert _texts(out["stories"]["s"]) == NEW_TEXTS


def test_photo_is_replaced_or_reported(tmp_path: Path) -> None:
    page = {
        "textFrames": [_frame(1, "s", 60)],
        "photos": [{"id": 9, "bounds": [100, 20, 200, 200], "link": "old.jpg"}],
    }
    stories = {"s": [_headline(), OLD_BODY]}

    replaced = _run(tmp_path, page, stories, [_article(image_path="new.jpg")])
    missing = _run(tmp_path, page, stories, [_article()])

    assert replaced["links"] == {"9": "new.jpg"}
    assert "СТАРЕ фото" not in replaced["log"]
    assert missing["links"] == {"9": "old.jpg"}
    assert "СТАРЕ фото" in missing["log"]


def test_long_text_narrows_the_body_but_never_the_headline(tmp_path: Path) -> None:
    wide_body = _para("Text", "Старе тіло.", **{**BODY, "horizontalScale": 100})

    out = _run(
        tmp_path,
        {"textFrames": [_frame(1, "s", 60, capacity=1)]},
        {"s": [_headline(), wide_body]},
        [_article(body="Дуже довгий текст. " * 40, subheading_indices=[])],
    )

    title, _lead, body = out["stories"]["s"]
    assert title["runs"][0]["horizontalScale"] == 85
    assert body["runs"][0]["horizontalScale"] == 97
    assert "не поміщається" in out["log"]


def test_mif_page_1_keeps_the_leads(tmp_path: Path) -> None:
    pink = {"pointSize": 9, "fontStyle": "Narrow Bold", "fillColor": "magenta"}
    stories = {
        "head": [_headline(horizontalScale=83)],
        "main": [OLD_LEAD, OLD_BODY],
        "storm": [
            _headline(pointSize=14, fillColor="magenta"),
            {
                "style": "Text",
                "runs": [
                    {"text": "3 вересня", **pink},
                    {"text": " – помірна активність, самопочуття може погіршитись.", **BODY},
                ],
            },
        ],
    }
    page = {
        "textFrames": [_frame(0x10, "head", 60), _frame(0x11, "main", 90), _frame(0x12, "storm", 90)],
        "photos": [{"id": 0x13, "bounds": [70, 20, 200, 200], "link": "old.jpg"}],
    }

    out = _run(
        tmp_path,
        page,
        stories,
        [
            _article("main", 1, role="main", image_path="new.jpg"),
            _article(
                "storm", 2, role="storm_forecast", title="Прогноз магнітних бур на жовтень",
                lead="3-4 жовтня – збурення.", body="6 жовтня – буря.", subheading_indices=[],
            ),
            _article("signs", 3, title="Народні прикмети жовтня"),
        ],
        status="planned_page1_special",
        page1_layout={
            "main_photo_frame_id": "13",
            "main_headline_frame_id": "10",
            "main_body_frame_id": "11",
            "storm_forecast_frame_id": "12",
        },
    )

    assert _texts(out["stories"]["head"]) == NEW_TEXTS[:1]
    assert _texts(out["stories"]["main"]) == NEW_TEXTS[1:]
    storm = out["stories"]["storm"]
    assert _texts(storm) == [
        "Прогноз магнітних бур на жовтень", "3-4 жовтня – збурення.", "6 жовтня – буря."
    ]
    # No stray pink words left over from last month's dates.
    assert all("fillColor" not in run for para in storm[1:] for run in para["runs"])
    assert out["links"] == {str(0x13): "new.jpg"}
    assert "статтю 'Народні прикмети жовтня' треба поставити вручну" in out["log"]
