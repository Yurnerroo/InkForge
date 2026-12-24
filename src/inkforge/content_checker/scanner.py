"""Scan a weekly issue folder and build :class:`IssueContent`.

Expected folder layout (see docs/content-structure.md for the full spec)::

    2026-W40_gazeta-x/
      01/
        1_1_lider-tyzhnya.docx
        1_1_lider-tyzhnya.jpg
        1_2_korotko.docx
      02/
        2_1_sport.docx
        2_1_sport.jpg

Each file's stem must match ``{page}_{order}_{slug}``. ``page`` in the
stem should agree with the page-folder's number; a mismatch is reported
as a warning rather than a hard failure, since the layout can still
proceed with the folder name taken as authoritative.
"""

from __future__ import annotations

import re
from pathlib import Path

from .docreader import read_text_metrics_multi
from .imagereader import read_image_info
from .models import ArticleContent, IssueContent, PageContent

TEXT_EXTENSIONS = {".docx", ".doc", ".txt"}
IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".tif", ".tiff"}
UNSUPPORTED_IMAGE_EXTENSIONS = {".webp", ".jfif", ".heic", ".heif", ".avif", ".gif", ".bmp"}
"""Photos the layout artist may drop in, but that Level 2 does not place."""

FONTS_FOLDER_NAME = "FONTS"
"""Назва обов'язкової підпапки випуску з файлами шрифтів (.ttf/.otf/.ttc) —
див. docs/content-structure.md. Виключається зі сканування сторінок, щоб
ніколи не потрапити в manifest.json як фейкова "сторінка" (реальний
виробничий баг: "Document fonts" з IDML-експорту раніше саме так і
траплялось, з 0 статей)."""

_STEM_PATTERN = re.compile(r"^(?P<page>\d+)_(?P<order>\d+)_(?P<slug>.+)$")


def is_fonts_folder_name(name: str) -> bool:
    """Регістронезалежна перевірка, чи ``name`` — назва папки шрифтів."""

    return name.strip().lower() == FONTS_FOLDER_NAME.lower()


def _iter_page_folders(root: Path) -> list[Path]:
    folders = [
        p for p in root.iterdir() if p.is_dir() and not is_fonts_folder_name(p.name)
    ]

    def sort_key(p: Path) -> tuple[int, str]:
        try:
            return (0, f"{int(p.name):04d}")
        except ValueError:
            return (1, p.name)

    return sorted(folders, key=sort_key)


def scan_issue(root: Path, newspaper: str = "") -> IssueContent:
    """Scan ``root`` (a weekly issue folder) and return its parsed content."""

    root = Path(root)
    issue = IssueContent(root=root, newspaper=newspaper)

    if not root.is_dir():
        issue.warnings.append(f"Issue folder not found: {root}")
        return issue

    for folder in _iter_page_folders(root):
        issue.pages.append(_scan_page_folder(folder))

    return issue


def _scan_page_folder(folder: Path) -> PageContent:
    page = PageContent(page=folder.name)

    grouped: dict[str, dict[str, Path]] = {}
    for file in sorted(folder.iterdir()):
        if not file.is_file():
            continue
        stem, suffix = file.stem, file.suffix.lower()
        if suffix in TEXT_EXTENSIONS:
            grouped.setdefault(stem, {})["text"] = file
        elif suffix in IMAGE_EXTENSIONS:
            grouped.setdefault(stem, {})["image"] = file
        elif suffix in UNSUPPORTED_IMAGE_EXTENSIONS:
            page.unused_photos.append(file.name)
            page.folder_warnings.append(
                f"Фото '{file.name}' пропущено: формат {suffix} не підтримується. "
                "Збережіть його як .jpg, .png або .tif з тією самою назвою."
            )
        else:
            page.folder_warnings.append(f"Unrecognized file skipped: {file.name}")

    unmatched_photos: list[Path] = []
    seen_orders: dict[int, str] = {}
    for stem, files in sorted(grouped.items()):
        # A photo without a text of the same name is not an article: counting
        # it as one would make Level 2 look for a frame that does not exist.
        if "text" not in files:
            unmatched_photos.append(files["image"])
            continue

        match = _STEM_PATTERN.match(stem)
        if not match:
            if "image" in files:
                unmatched_photos.append(files["image"])
            page.folder_warnings.append(
                f"File name doesn't match '{{page}}_{{order}}_{{slug}}' pattern: {stem}"
            )
            continue

        order = int(match.group("order"))
        slug = match.group("slug")
        stem_page = match.group("page")

        base_warnings: list[str] = []
        try:
            if int(stem_page) != int(folder.name):
                base_warnings.append(
                    f"File prefix page '{stem_page}' differs from folder page '{folder.name}'"
                )
        except ValueError:
            base_warnings.append(
                f"Could not compare file prefix page '{stem_page}' with folder page '{folder.name}'"
            )

        if order in seen_orders:
            base_warnings.append(
                f"Duplicate article order {order} on this page (also used by '{seen_orders[order]}')"
            )
        else:
            seen_orders[order] = stem

        image_path = files.get("image")
        image_info = None
        image_warnings: list[str] = []
        if image_path is not None:
            image_info = read_image_info(image_path)
            if image_info is None:
                image_warnings.append(f"Could not read image file: {image_path.name}")
            else:
                image_warnings.extend(image_info.warnings)

        text_path = files["text"]
        texts = read_text_metrics_multi(text_path)
        multi = len(texts) > 1
        for sub_order, text in enumerate(texts):
            # The shared photo file (if any) is only attached to the first
            # split article -- we don't know which one it actually depicts,
            # so we don't guess by attaching it to all of them.
            is_first = sub_order == 0
            article = ArticleContent(
                page=folder.name,
                order=order,
                slug=slug,
                sub_order=sub_order,
                text_path=text_path,
                image_path=image_path if is_first else None,
                image_info=image_info if is_first else None,
                title=text.title,
                lead=text.lead,
                body=text.body,
                word_count=text.word_count,
                char_count=text.char_count,
                has_lead_paragraph=text.has_lead_paragraph,
                subheading_indices=list(text.subheading_indices),
            )
            article.warnings.extend(base_warnings)
            article.warnings.extend(text.warnings)
            if is_first:
                article.warnings.extend(image_warnings)
            if multi:
                article.warnings.append(
                    f"Split from a multi-article file (part {sub_order + 1} of {len(texts)})"
                )
            page.articles.append(article)

    page.articles.sort(key=lambda a: (a.order, a.sub_order))
    page.unused_photos.extend(photo.name for photo in unmatched_photos)
    _warn_about_unmatched_photos(page, unmatched_photos)
    return page


def _warn_about_unmatched_photos(page: PageContent, photos: list[Path]) -> None:
    """Report photos no article claims, naming the texts still without one.

    The pairing itself is left to the layout artist: the convention is an
    identical file name (docs/content-structure.md), so we never guess.
    """

    if not photos:
        return

    free_stems = list(
        dict.fromkeys(
            article.text_path.stem
            for article in page.articles
            if article.sub_order == 0 and article.text_path and article.image_path is None
        )
    )
    for photo in photos:
        if free_stems:
            hint = (
                "Дайте йому назву тексту, до якого воно належить: "
                + ", ".join(f"'{stem}{photo.suffix}'" for stem in free_stems)
                + "."
            )
        else:
            hint = "Усі статті цієї сторінки вже мають фото."
        page.folder_warnings.append(
            f"Фото '{photo.name}' не буде використано: немає тексту з такою самою назвою. {hint}"
        )
