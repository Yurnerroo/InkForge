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
    "Imprint": {"pointSize": 7},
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
    script_args = plan.pop("script_args", {})
    unused_photos = plan.pop("unused_photos", [])
    doc_path = tmp_path / "doc.json"
    plan_path = tmp_path / "plan.json"
    doc_path.write_text(
        json.dumps(
            {"styles": STYLES, "pages": [page], "stories": stories, "scriptArgs": script_args}
        ),
        encoding="utf-8",
    )
    full_plan = {
        "newspaper_id": "mif",
        "paragraph_style_roles": ROLES,
        "inline_headline_min_point_size": 12,
        "min_horizontal_scale": 97,
        "max_horizontal_scale": 102,
        "pages": [
            {"page": 1, "status": status, "articles": articles, "unused_photos": unused_photos}
        ],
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
        {"textFrames": [_frame(1, "s", 60, 160)]},
        {"s": [_headline(), wide_body]},
        [_article(body="Дуже довгий текст. " * 80, subheading_indices=[])],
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


# --- Matching the number of article slots -----------------------------------


def _body(length: int) -> dict[str, Any]:
    return _para("Text", ("Слово за словом. " * 400)[:length], **BODY)


def _three_rows() -> tuple[dict[str, Any], dict[str, Any]]:
    """Like MIF_9 page 7: two one-frame articles, then a two-frame main one."""

    page = {
        "textFrames": [
            _frame(1, "a", 62, 264, columns=3),
            _frame(2, "b", 281, 427, columns=2),
            _frame(3, "h", 445, 465),
            _frame(4, "m", 474, 792, columns=3),
        ],
        "photos": [{"id": 9, "bounds": [500, 174, 640, 348], "link": "old.jpg"}],
        "lines": [
            {"id": 21, "bounds": [272, 20, 272, 500]},
            {"id": 22, "bounds": [436, 20, 436, 500]},
        ],
    }
    stories = {
        "a": [_headline("Text", pointSize=20), _body(1500)],
        "b": [_headline("Zag_small"), _body(1200)],
        "h": [_headline()],
        "m": [OLD_LEAD, _body(2500)],
    }
    return page, stories


def _run_slots(
    tmp_path: Path, page: dict[str, Any], stories: dict[str, Any], *lengths: int, **plan: Any
) -> dict[str, Any]:
    articles = [
        _article(f"n{i}", i, title=f"Нова {i}", body=_body(size)["runs"][0]["text"],
                 subheading_indices=[], image_path=f"n{i}.jpg")
        for i, size in enumerate(lengths, 1)
    ]
    return _run(tmp_path, page, stories, articles, **{"flexible_article_slots": True, **plan})


def _frames(out: dict[str, Any]) -> dict[int, dict[str, Any]]:
    return {f["id"]: f for f in out["frames"][0]["text"]}


def _assert_tidy(out: dict[str, Any], top: int = 62, bottom: int = 792) -> None:
    """Text fits, frames fill the same area, nothing overlaps, wrap is back on."""

    frames = sorted(out["frames"][0]["text"], key=lambda f: f["bounds"])
    assert not any(f["overflows"] for f in frames)
    assert frames[0]["bounds"][0] == pytest.approx(top)
    assert max(f["bounds"][2] for f in frames) == pytest.approx(bottom)
    for i, a in enumerate(frames):
        for b in frames[i + 1 :]:
            (t1, l1, b1, r1), (t2, l2, b2, r2) = a["bounds"], b["bounds"]
            assert min(b1, b2) <= max(t1, t2) or min(r1, r2) <= max(l1, l2)
    assert all(p["wrap"] == "BoundingBox" for p in out["frames"][0]["photos"])
    for line in out["frames"][0]["lines"]:
        top, left, bottom, right = line["bounds"]
        for t, l, b, r in (f["bounds"] for f in frames):
            assert not (t < bottom and top < b and l < right and left < r), "line crosses text"


def test_smallest_slot_is_removed_when_there_are_fewer_articles(tmp_path: Path) -> None:
    out = _run_slots(tmp_path, *_three_rows(), 1500, 2500)

    assert sorted(_frames(out)) == [1, 3, 4]
    assert _texts(out["stories"]["a"])[0] == "Нова 1"
    assert _texts(out["stories"]["h"]) == ["Нова 2"]
    _assert_tidy(out)
    assert "прибрано місць під статті: 1" in out["log"]


def test_photo_moves_together_with_its_article(tmp_path: Path) -> None:
    out = _run_slots(tmp_path, *_three_rows(), 1500, 2500)

    (photo,) = out["frames"][0]["photos"]
    top, _left, bottom, _right = photo["bounds"]
    assert top - _frames(out)[4]["bounds"][0] == pytest.approx(26)
    assert bottom - top == pytest.approx(140)
    assert photo["link"] == "n2.jpg"


def test_removed_article_takes_its_photo_along(tmp_path: Path) -> None:
    page, stories = _three_rows()
    page["photos"].append({"id": 8, "bounds": [300, 350, 400, 500], "link": "gone.jpg"})

    out = _run_slots(tmp_path, page, stories, 1500, 2500)

    assert [p["id"] for p in out["frames"][0]["photos"]] == [9]


def test_neighbour_widens_when_a_side_by_side_article_goes(tmp_path: Path) -> None:
    """MIF_9 -> MIF_10, page 2."""

    page = {
        "textFrames": [
            _frame(1, "a", 61, 245, columns=3),
            {"id": 2, "story": "b", "bounds": [262, 20, 446, 330], "columns": 2},
            {"id": 3, "story": "c", "bounds": [262, 345, 446, 500], "columns": 1},
            _frame(4, "m", 461, 760, columns=3),
        ],
        "lines": [
            {"id": 21, "bounds": [253, 20, 253, 500]},
            {"id": 23, "bounds": [262, 337, 446, 337]},
            {"id": 22, "bounds": [454, 20, 454, 500]},
        ],
    }
    stories = {k: [_headline(), _body(900)] for k in "abcm"}

    out = _run_slots(tmp_path, page, stories, 1200, 900, 2000)

    frames = _frames(out)
    assert sorted(frames) == [1, 2, 4]
    assert (frames[2]["bounds"][1], frames[2]["bounds"][3]) == (20, 500)
    assert sorted(line["id"] for line in out["frames"][0]["lines"]) == [21, 22]
    _assert_tidy(out, 61, 760)


def test_slot_is_added_next_to_the_smallest_one(tmp_path: Path) -> None:
    page, stories = _three_rows()

    out = _run_slots(tmp_path, page, stories, 1200, 900, 700, 1800)

    frames = _frames(out)
    (new_id,) = set(frames) - {1, 2, 3, 4}
    assert frames[2]["bounds"][0] < frames[new_id]["bounds"][0] < frames[3]["bounds"][0]
    new_story = out["stories"][frames[new_id]["story"]]
    assert _texts(new_story)[0] == "Нова 3"
    assert new_story[0]["style"] == "Zag_small"
    assert _texts(out["stories"]["b"])[0] == "Нова 2"
    _assert_tidy(out)
    assert "додано місце під статтю 'n3'" in out["log"]


def test_neighbouring_articles_get_different_column_counts(tmp_path: Path) -> None:
    removed = _frames(_run_slots(tmp_path, *_three_rows(), 1500, 2500))
    added = _frames(_run_slots(tmp_path, *_three_rows(), 1200, 900, 700, 1800))

    assert [removed[i]["columns"] for i in (1, 4)] == [2, 3]
    in_order = sorted((f for f in added.values() if f["id"] != 3), key=lambda f: f["bounds"])
    columns = [f["columns"] for f in in_order]
    assert all(a != b for a, b in zip(columns, columns[1:], strict=False))


def test_height_follows_text_length_even_when_the_count_matches(tmp_path: Path) -> None:
    page = {"textFrames": [_frame(1, "a", 62, 300, columns=4), _frame(2, "b", 316, 792, columns=3)]}
    stories = {"a": [_headline(), _body(1500)], "b": [_headline(), _body(3000)]}

    frames = _frames(out := _run_slots(tmp_path, page, stories, 3000, 1500))

    heights = {i: f["bounds"][2] - f["bounds"][0] for i, f in frames.items()}
    assert heights[1] > 1.5 * heights[2]
    assert frames[2]["bounds"][0] - frames[1]["bounds"][2] == pytest.approx(16)
    _assert_tidy(out)


def test_headline_frame_grows_for_a_longer_title(tmp_path: Path) -> None:
    page, stories = _three_rows()
    long_title = _article("n2", 2, title="Дуже довгий заголовок " * 5, subheading_indices=[])

    out = _run(
        tmp_path, page, stories, [_article("n1", 1), long_title], flexible_article_slots=True
    )

    top, _l, bottom, _r = _frames(out)[3]["bounds"]
    assert bottom - top > 25
    assert _frames(out)[4]["bounds"][0] - bottom == pytest.approx(9)
    _assert_tidy(out)


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        (lambda p: p.update(others=[{"id": 77, "bounds": [270, 20, 272, 500]}]), "id 77"),
        (lambda p: p["textFrames"][1].update(threaded=True), "зв'язані текстові фрейми"),
        (lambda p: p["textFrames"][1].update(bounds=[200, 20, 427, 500]), "не рядами"),
    ],
    ids=["divider-line", "threaded", "overlapping"],
)
def test_page_it_does_not_understand_is_left_alone(
    tmp_path: Path, change: Any, reason: str
) -> None:
    page, stories = _three_rows()
    change(page)

    out = _run_slots(tmp_path, page, stories, 1500, 2500)

    assert [f["bounds"] for f in out["frames"][0]["text"]] == [
        f["bounds"] for f in page["textFrames"]
    ]
    assert _texts(out["stories"]["a"]) == _texts(stories["a"])
    assert reason in out["log"]


def test_slots_stay_put_unless_the_profile_allows_it(tmp_path: Path) -> None:
    page, stories = _three_rows()

    out = _run_slots(tmp_path, page, stories, 1500, 2500, flexible_article_slots=False)

    assert sorted(_frames(out)) == [1, 2, 3, 4]
    assert _texts(out["stories"]["a"]) == _texts(stories["a"])


def test_another_articles_photo_does_not_distort_the_shares(tmp_path: Path) -> None:
    page = {
        "textFrames": [_frame(1, "a", 62, 420, columns=2), _frame(2, "b", 436, 792, columns=3)],
        "photos": [{"id": 9, "bounds": [90, 20, 290, 500], "link": "old.jpg"}],
    }
    stories = {"a": [_headline(), _body(2000)], "b": [_headline(), _body(2000)]}

    frames = _frames(_run_slots(tmp_path, page, stories, 2200, 2200))

    # Same text in both, but the first also holds a full-width 200 pt photo. If
    # that photo pushed the second text too, they would come out almost equal.
    heights = {i: f["bounds"][2] - f["bounds"][0] for i, f in frames.items()}
    assert heights[1] - heights[2] > 150


def test_narrowed_text_makes_room_for_the_other_article(tmp_path: Path) -> None:
    """MIF_10, page 3: one article already at 97%, the other still at 100%."""

    page = {"textFrames": [_frame(1, "a", 62, 400), _frame(2, "b", 416, 792)]}
    stories = {
        "a": [_headline(), _para("Text", "Старе тіло.", **{**BODY, "horizontalScale": 97})],
        "b": [_headline(), _para("Text", "Старе тіло.", **{**BODY, "horizontalScale": 100})],
    }

    out = _run_slots(tmp_path, page, stories, 3185, 3185)

    _assert_tidy(out)
    assert out["stories"]["b"][-1]["runs"][0]["horizontalScale"] == 97


def test_footer_below_the_articles_is_ignored(tmp_path: Path) -> None:
    """MIF page 2 has the imprint line under the last article."""

    page, stories = _three_rows()
    page["textFrames"].append(_frame(5, "imprint", 800, 815))
    stories["imprint"] = [_para("Imprint", "Газета, наклад")]

    out = _run_slots(
        tmp_path, page, stories, 1500, 2500,
        paragraph_style_roles={**ROLES, "static_boilerplate": "Imprint"},
    )

    assert sorted(_frames(out)) == [1, 3, 4, 5]
    assert _frames(out)[5]["bounds"] == [800, 20, 815, 500]
    assert _texts(out["stories"]["imprint"]) == ["Газета, наклад"]


# --- Photos ----------------------------------------------------------------


def _one_article(length: int, photo: list[int] | None = None) -> tuple[dict[str, Any], Any]:
    page = {
        "textFrames": [_frame(1, "s", 62, 462, columns=3)],
        "photos": [{"id": 9, "bounds": photo or [100, 240, 300, 500], "link": "old.jpg"}],
    }
    return page, {"s": [_headline(), _body(length)]}


def _photos(out: dict[str, Any]) -> list[dict[str, Any]]:
    return out["frames"][0]["photos"]


def test_photo_shrinks_only_as_much_as_the_text_needs(tmp_path: Path) -> None:
    out = _run_slots(tmp_path, *_one_article(1000), 2900)

    (photo,) = _photos(out)
    top, left, bottom, right = photo["bounds"]
    assert 85 <= bottom - top < 200
    assert (right - left) / (bottom - top) == pytest.approx(260 / 200)
    assert (top, right) == (100, 500)  # stays against the column edge it touched
    assert photo["fitted"]
    _assert_tidy(out, 62, 462)
    # One percent bigger and the text would not fit.
    free = (480 * 400 - (right - left) * (bottom - top)) / (480 * 400)
    assert free < 0.96
    assert "зменшено до" in out["log"]


def test_photo_is_removed_when_shrinking_is_not_enough(tmp_path: Path) -> None:
    out = _run_slots(tmp_path, *_one_article(1000), 3480)

    assert _photos(out) == []
    _assert_tidy(out, 62, 462)
    assert "прибрано фото статті 'n1' (n1.jpg)" in out["log"]
    assert "не поміщається" not in out["log"]


def test_text_too_long_even_without_photos_is_flagged(tmp_path: Path) -> None:
    out = _run_slots(tmp_path, *_one_article(1000), 5000)

    assert _photos(out) == []
    assert "стаття 'n1' не поміщається у фрейм" in out["log"]


def test_photo_keeps_its_size_when_the_text_fits(tmp_path: Path) -> None:
    out = _run_slots(tmp_path, *_one_article(1000), 1500)

    (photo,) = _photos(out)
    assert photo["bounds"] == [100, 240, 300, 500]
    assert photo["fitted"]
    assert photo["link"] == "n1.jpg"


def test_smaller_photo_goes_first(tmp_path: Path) -> None:
    page = {
        "textFrames": [_frame(1, "a", 62, 300, columns=2), _frame(2, "b", 316, 792, columns=3)],
        "photos": [
            {"id": 8, "bounds": [90, 300, 200, 500], "link": "a.jpg"},
            {"id": 9, "bounds": [350, 200, 550, 500], "link": "b.jpg"},
        ],
    }
    stories = {"a": [_headline(), _body(1000)], "b": [_headline(), _body(2000)]}

    out = _run_slots(tmp_path, page, stories, 3030, 3030)

    assert [p["id"] for p in _photos(out)] == [9]
    _assert_tidy(out)


def test_old_photo_without_a_replacement_is_removed(tmp_path: Path) -> None:
    page, stories = _one_article(1000)

    out = _run(tmp_path, page, stories, [_article("n1")], flexible_article_slots=True)

    assert _photos(out) == []
    assert "прибрано старе фото біля статті 'n1'" in out["log"]


def test_old_photo_stays_while_the_page_has_unused_files(tmp_path: Path) -> None:
    """A misnamed file most likely belongs there, so the frame is still needed."""

    page, stories = _one_article(1000)

    out = _run(
        tmp_path, page, stories, [_article("n1")],
        flexible_article_slots=True, unused_photos=["7_1.jpg"],
    )

    assert [p["link"] for p in _photos(out)] == ["old.jpg"]
    assert "СТАРЕ фото. Невикористані файли цієї сторінки: 7_1.jpg" in out["log"]


def test_old_photo_never_costs_text_its_place(tmp_path: Path) -> None:
    page, stories = _one_article(1000)
    article = _article("n1", body=_body(3000)["runs"][0]["text"], subheading_indices=[])

    out = _run(
        tmp_path, page, stories, [article], flexible_article_slots=True, unused_photos=["7.jpg"]
    )

    assert _photos(out) == []
    assert "прибрано старе фото" in out["log"]
    assert "лишилось СТАРЕ фото" not in out["log"]
    _assert_tidy(out, 62, 462)


def test_photo_shrinks_in_place_when_slots_are_fixed(tmp_path: Path) -> None:
    page, stories = _one_article(1000)
    page["photos"].append({"id": 7, "bounds": [500, 20, 700, 300], "link": "elsewhere.jpg"})

    out = _run_slots(tmp_path, page, stories, 2900, flexible_article_slots=False)

    photos = {p["id"]: p for p in _photos(out)}
    assert photos[9]["bounds"][2] < 300
    assert photos[7]["bounds"] == [500, 20, 700, 300]  # not on the text, cannot help it
    assert _frames(out)[1]["bounds"] == [62, 20, 462, 500]
    assert not _frames(out)[1]["overflows"]


def _run_page1(tmp_path: Path, length: int) -> dict[str, Any]:
    page = {
        "textFrames": [
            {"id": 0x10, "story": "head", "bounds": [185, 23, 230, 333]},
            {"id": 0x11, "story": "main", "bounds": [470, 23, 728, 333], "columns": 2},
            {"id": 0x12, "story": "storm", "bounds": [477, 348, 729, 516]},
        ],
        "photos": [{"id": 0x13, "bounds": [240, 23, 460, 333], "link": "old.jpg"}],
    }
    stories = {
        "head": [_headline()],
        "main": [OLD_LEAD, _body(1200)],
        "storm": [_headline(pointSize=14), _body(400)],
    }
    main = _article(
        "main", role="main", image_path="new.jpg",
        body=_body(length)["runs"][0]["text"], subheading_indices=[],
    )
    return _run(
        tmp_path, page, stories, [main],
        status="planned_page1_special",
        page1_layout={
            "main_photo_frame_id": "13",
            "main_headline_frame_id": "10",
            "main_body_frame_id": "11",
            "storm_forecast_frame_id": "12",
        },
    )


def test_page_1_photo_is_cropped_to_make_room(tmp_path: Path) -> None:
    out = _run_page1(tmp_path, 1800)

    (photo,) = _photos(out)
    top, left, bottom, right = photo["bounds"]
    assert (left, right) == (23, 333)
    assert 110 <= bottom - top < 220
    assert photo["fitted"] and photo["wrap"] == "BoundingBox"
    body = _frames(out)[0x11]
    assert body["bounds"][0] == pytest.approx(bottom + 10)
    assert body["bounds"][2] == 728
    assert not body["overflows"]
    assert _frames(out)[0x12]["bounds"] == [477, 348, 729, 516]


def test_page_1_photo_goes_only_as_a_last_resort(tmp_path: Path) -> None:
    assert len(_photos(_run_page1(tmp_path, 1100))) == 1

    out = _run_page1(tmp_path, 2500)

    assert _photos(out) == []
    assert not _frames(out)[0x11]["overflows"]
    assert "прибрано ГОЛОВНЕ фото (new.jpg)" in out["log"]


# --- Issue number and date -------------------------------------------------


@pytest.mark.parametrize(
    ("old", "args", "new"),
    [
        (
            "№ 9 (124)  / вересень / 2026 /  Ціна – 9 грн. ",
            {},
            "№ 10 (125)  / жовтень / 2026 /  Ціна – 9 грн. ",
        ),
        ("№ 9,  вересень  2026 р.  ", {}, "№ 10,  жовтень  2026 р.  "),
        ("№ 9 (918) від 26.02.2026 р.", {"issueDate": "2026-03-05"}, "№ 10 (919) від 05.03.2026 р."),
        ("№ 9 (918) від 26.02.2026 р.", {"totalNumber": "1000"}, "№ 10 (1000) від 01.10.2026 р."),
        (
            "№ 12 (127)  / грудень / 2026 / ",
            {"issueDate": "2027-01-05", "issueNumber": "1"},
            "№ 1 (128)  / січень / 2027 / ",
        ),
    ],
    ids=["mif", "dyhovnist", "ty-i-ya", "total-given", "new-year"],
)
def test_issue_line_is_updated(
    tmp_path: Path, old: str, args: dict[str, str], new: str
) -> None:
    line = _para("Text", old, pointSize=7.5, fillColor="Paper")
    stories = {"line": [line], "s": [_headline(), OLD_BODY]}
    page = {"textFrames": [_frame(5, "line", 10, 30), _frame(1, "s", 60)]}

    out = _run(tmp_path, page, stories, [_article()], script_args=args)

    assert _texts(out["stories"]["line"]) == [new]
    (run,) = out["stories"]["line"][0]["runs"]  # still one look for the whole line
    assert (run["pointSize"], run["fillColor"]) == (7.5, "Paper")


def test_text_mentioning_an_issue_number_is_not_an_issue_line(tmp_path: Path) -> None:
    text = "№ 9 нашої газети за вересень 2026 року розповідав про чудову історію. " * 3
    stories = {"x": [_para("Imprint", text)], "s": [_headline(), OLD_BODY]}
    page = {"textFrames": [_frame(5, "x", 10, 30), _frame(1, "s", 60)]}

    out = _run(tmp_path, page, stories, [_article()])

    assert _texts(out["stories"]["x"]) == [text]
    assert "рядок із номером і датою випуску не знайдено" in out["log"]


# --- Divider lines ---------------------------------------------------------


def _gap_lines(out: dict[str, Any]) -> tuple[list[float], list[float]]:
    """Middles of the gaps between full-width frames, and the lines' heights."""

    frames = sorted((f["bounds"] for f in out["frames"][0]["text"] if f["id"] != 3), key=lambda b: b[0])
    title = _frames(out)[3]["bounds"]
    tops = [title[0] if b[0] > title[0] else b[0] for b in frames]
    gaps = [(a[2] + top) / 2 for a, top in zip(frames, tops[1:], strict=False)]
    return gaps, sorted(line["bounds"][0] for line in out["frames"][0]["lines"])


def test_a_line_leaves_with_its_article_and_the_rest_stay_centred(tmp_path: Path) -> None:
    out = _run_slots(tmp_path, *_three_rows(), 1500, 2500)

    gaps, lines = _gap_lines(out)
    assert len(lines) == 1
    assert lines == pytest.approx(gaps)


def test_a_line_comes_with_a_new_article(tmp_path: Path) -> None:
    out = _run_slots(tmp_path, *_three_rows(), 1200, 900, 700, 1800)

    gaps, lines = _gap_lines(out)
    assert len(lines) == 3
    assert lines == pytest.approx(gaps)


def test_lines_follow_when_only_the_heights_change(tmp_path: Path) -> None:
    out = _run_slots(tmp_path, *_three_rows(), 700, 2600, 1500)

    gaps, lines = _gap_lines(out)
    assert len(lines) == 2
    assert lines == pytest.approx(gaps)
    assert lines[0] < 250  # it was at 272


def test_a_single_article_has_no_lines(tmp_path: Path) -> None:
    out = _run_slots(tmp_path, *_three_rows(), 3500)

    assert out["frames"][0]["lines"] == []


def test_side_line_spans_its_row(tmp_path: Path) -> None:
    page = {
        "textFrames": [
            {"id": 1, "story": "a", "bounds": [62, 20, 300, 250], "columns": 2},
            {"id": 2, "story": "b", "bounds": [62, 270, 300, 500], "columns": 1},
            _frame(4, "m", 316, 792, columns=3),
        ],
        "lines": [
            {"id": 23, "bounds": [62, 260, 300, 260]},
            {"id": 21, "bounds": [308, 20, 308, 500]},
        ],
    }
    stories = {k: [_headline(), _body(900)] for k in "abm"}

    out = _run_slots(tmp_path, page, stories, 1600, 1500, 1800)

    lines = {line["id"]: line["bounds"] for line in out["frames"][0]["lines"]}
    row = _frames(out)[1]["bounds"]
    assert row[2] > 320
    assert lines[23] == pytest.approx([row[0], 260, row[2], 260])
    _assert_tidy(out)


def test_line_in_an_unexpected_place_stops_the_page(tmp_path: Path) -> None:
    page, stories = _three_rows()
    page["lines"].append({"id": 24, "bounds": [600, 20, 600, 500]})

    out = _run_slots(tmp_path, page, stories, 1500, 2500)

    assert "сторонній об'єкт id 24" in out["log"]
    assert _texts(out["stories"]["a"]) == _texts(stories["a"])


def test_adding_an_article_to_a_page_without_lines_asks_for_one(tmp_path: Path) -> None:
    out = _run_slots(tmp_path, *_one_article(1000), 700, 700)

    assert "додайте розділову лінію" in out["log"]
