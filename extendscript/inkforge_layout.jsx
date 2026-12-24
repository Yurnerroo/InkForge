/*
 * InkForge — Рівень 2, виконавець ExtendScript (Adobe InDesign).
 *
 * СТАТУС: частковий. Запускався на реальному InDesign 2021 (MIF, вересень
 * 2026) у старішій версії; поточна версія перевірена лише на імітації
 * InDesign (tests/extendscript/). Реалізовано:
 *
 *   1. Preflight шрифтів (checkFonts).
 *   2. Номер, наскрізний номер і дата в рядку випуску (updateIssueLines).
 *   3. Групування фреймів сторінки навколо заголовків (findArticleClusters).
 *      Стаття може лежати цілою в одному фреймі або бути розділена на фрейм
 *      заголовка і фрейм(и) ліда/тіла -- підтримуються обидва варіанти.
 *   4. Вставка статті повністю (insertParts): старе форматування скидається,
 *      кожна частина отримує оформлення такої самої частини шаблону.
 *   5. Заміна фото без спотворення. Старе фото без заміни прибирається; якщо
 *      текст не поміщається -- фото зменшуються, потім прибираються
 *      (makeRoomWithPhotos).
 *   6. Підтискання Horizontal Scale тексту (не заголовка) до 97%
 *      (fitFrameText).
 *   7. Чергування шрифту заголовка, де правило підтверджено
 *      (applyHeadlineFontAlternation, наразі "Ти і Я").
 *   8. Сторінка 1 МІФ за фіксованими фреймами (applyMifPage1Special).
 *
 *   9. Кількість місць під статті: зайві прибираються, бракуючі додаються,
 *      висота ділиться за обсягом тексту (matchSlotCount, shareHeight) -- для
 *      газет із flexible_article_slots у профілі, наразі MIF.
 *      Розділові лінії рухаються, додаються й зникають разом зі статтями.
 *
 * Якщо будова сторінки незрозуміла або для якоїсь статті немає місця,
 * сторінка лишається без жодних змін.
 *
 * ЩЕ НЕ РЕАЛІЗОВАНО (навмисно, не забуто):
 *   - Tracking: верстальниця ним текст не стискає (MIF 7-10).
 *   - Збільшення фото, коли тексту замало.
 *   - Виділення слів усередині абзацу (напр. рожеві дати в прогнозі
 *     магнітних бур): абзац отримує одне оформлення.
 *
 * Вхід: шлях до layout_plan.json (записаного `inkforge-plan`) і шлях до
 * файла-основи (.indd попереднього випуску цієї газети).
 *
 * Запуск (для ручного тестування, коли план готовий):
 *   InDesign -> Window > Utilities > Scripts -> User -> запустити цей файл.
 *   Якщо app.scriptArgs не задані (звичайний запуск з панелі Scripts),
 *   скрипт запитає обидва файли через діалог вибору файлу.
 */

#target indesign

// ExtendScript -- це ES3-рушій і НЕ має вбудованого JSON.parse/stringify
// (на відміну від сучасного браузерного/Node.js JS). Підключаємо
// стандартний публічний поліфіл (Дуглас Крокфорд, json2.js), який сам
// нічого не робить, якщо JSON вже є в середовищі.
#include "vendor/json2.jsx"

// $.writeln пише лише в ExtendScript-консоль, яку launcher НЕ бачить (COM
// DoScript не перехоплює цей потік) — тому раніше всі попередження про
// пропущені сторінки/фрейми "губилися": launcher показував "Готово" навіть
// якщо всю сторінку 2 чи 3 мовчки пропущено через невідповідність кількості
// кластерів. RUN_LOG/log() дублює кожне повідомлення і в консоль (для
// ручного відлагодження в InDesign), і в масив, що main() повертає одним
// рядком — DoScript вже прокидає цей рядок у Python (indesign_bridge.py)
// і в JSON-відповідь /api/execute, де launcher UI його показує.
var RUN_LOG = [];
// Сторінки, пропущені захисним принципом "не вгадувати" (невідповідна
// кількість кластерів/ролей) -- НЕ ручні сторінки на кшталт 8, а справжні
// збої автоматизації, які варто показати верстальниці окремим підсумком.
var SKIPPED_PAGES = [];
// Сторінки, що заповнені, але потребують ока верстальниці: старе фото, текст
// не поміщається, стаття для ручної вставки.
var ATTENTION = [];

function log(message) {
    $.writeln(message);
    RUN_LOG.push(message);
}

function readTextFile(file) {
    file.encoding = "UTF-8";
    file.open("r");
    var content = file.read();
    file.close();
    return content;
}

function scriptArg(key) {
    try {
        if (app.scriptArgs.isDefined(key)) {
            return app.scriptArgs.get(key);
        }
    } catch (e) {
        // app.scriptArgs недоступний у деяких режимах запуску — це нормально
    }
    return null;
}

function pickFile(promptText, scriptArgKey) {
    var fromArgs = scriptArg(scriptArgKey);
    if (fromArgs) {
        return new File(fromArgs);
    }
    var picked = File.openDialog(promptText);
    if (!picked) {
        throw new Error("Файл не вибрано: " + promptText);
    }
    return picked;
}

function loadLayoutPlan(planFile) {
    var raw = readTextFile(planFile);
    return JSON.parse(raw);
}

/**
 * Preflight шрифтів: звіряє список очікуваних шрифтів (з профілю газети,
 * прокинутий у layout_plan.json) з реальним статусом шрифтів на цій машині.
 * Повертає масив рядків-попереджень; рішення "верстати попри це чи ні"
 * лишається за верстальницею (див. docs/architecture.md, "Ризик доступності
 * шрифтів").
 */
function checkFonts(plan) {
    var warnings = [];
    var expected = [].concat(plan.fonts_installed || [], plan.fonts_substituted || []);
    for (var i = 0; i < expected.length; i++) {
        var name = expected[i];
        var font = app.fonts.itemByName(name);
        if (!font.isValid) {
            warnings.push("Шрифт '" + name + "' не знайдено на цій машині взагалі.");
            continue;
        }
        if (font.status !== FontStatus.INSTALLED) {
            warnings.push(
                "Шрифт '" + name + "' наразі має статус " + font.status + " (очікувалось INSTALLED)."
            );
        }
    }
    return warnings;
}

/**
 * Запитує дату й номер випуску для колонтитула. Спершу пробує
 * app.scriptArgs (щоб у майбутньому Рівень 3 міг передати їх напряму без
 * діалогу), інакше показує простий діалог.
 */
function promptForIssueMeta() {
    var issueDate = scriptArg("issueDate");
    var issueNumber = scriptArg("issueNumber");
    var totalNumber = scriptArg("totalNumber");
    if (issueDate && issueNumber) {
        return { issueDate: issueDate, issueNumber: issueNumber, totalNumber: totalNumber };
    }

    var dialog = new Window("dialog", "InkForge — дані випуску");
    dialog.add("statictext", undefined, "Дата випуску:");
    var dateField = dialog.add("edittext", undefined, issueDate || "");
    dateField.characters = 20;
    dialog.add("statictext", undefined, "Номер випуску:");
    var numberField = dialog.add("edittext", undefined, issueNumber || "");
    numberField.characters = 20;
    var buttons = dialog.add("group");
    buttons.add("button", undefined, "OK", { name: "ok" });
    buttons.add("button", undefined, "Скасувати", { name: "cancel" });
    if (dialog.show() !== 1) {
        throw new Error("Скасовано користувачем.");
    }
    return { issueDate: dateField.text, issueNumber: numberField.text, totalNumber: totalNumber };
}

var MONTH_NAMES = [
    "січень", "лютий", "березень", "квітень", "травень", "червень",
    "липень", "серпень", "вересень", "жовтень", "листопад", "грудень"
];
var MAX_ISSUE_LINE_LENGTH = 120;

/**
 * Розбирає дату випуску: "2026-10-01" (лаунчер) або "01.10.2026" (діалог).
 */
function parseIssueDate(text) {
    var iso = /^\s*(\d{4})-(\d{1,2})-(\d{1,2})\s*$/.exec(String(text || ""));
    var local = /^\s*(\d{1,2})\.(\d{1,2})\.(\d{4})\s*$/.exec(String(text || ""));
    if (!iso && !local) {
        return null;
    }
    var date = iso
        ? { year: iso[1], month: Number(iso[2]), day: Number(iso[3]) }
        : { year: local[3], month: Number(local[2]), day: Number(local[1]) };
    return date.month >= 1 && date.month <= 12 && date.day >= 1 && date.day <= 31 ? date : null;
}

/**
 * Знаходить у рядку номер, наскрізний номер і дату. Підходять усі три газети:
 * "№ 9 (124) / вересень / 2026 / Ціна...", "№ 9, вересень 2026 р.",
 * "№ 9 (918) від 26.02.2026 р.". Повертає null, якщо це не рядок випуску.
 */
function parseIssueLine(text) {
    if (text.length > MAX_ISSUE_LINE_LENGTH) {
        return null;
    }
    function part(match, value) {
        return { start: match.index + match[0].indexOf(value), value: value };
    }
    var number = /^\s*№\s*(\d+)/.exec(text);
    if (!number) {
        return null;
    }
    var found = { number: part(number, number[1]), total: null, date: null, month: null, year: null };
    var total = /\(\s*(\d+)\s*\)/.exec(text);
    if (total) {
        found.total = part(total, total[1]);
    }
    var date = /\d{1,2}\.\d{1,2}\.\d{4}/.exec(text);
    if (date) {
        found.date = part(date, date[0]);
        return found;
    }
    for (var i = 0; i < MONTH_NAMES.length; i++) {
        var at = text.toLowerCase().indexOf(MONTH_NAMES[i]);
        if (at >= 0) {
            found.month = { start: at, value: text.substr(at, MONTH_NAMES[i].length) };
        }
    }
    var year = /20\d\d/.exec(text);
    if (!found.month || !year) {
        return null;
    }
    found.year = part(year, year[0]);
    return found;
}

/**
 * Замінює шматок тексту, зберігаючи його оформлення.
 */
function replaceInStory(story, piece, text) {
    if (piece.value === text) {
        return;
    }
    for (var i = piece.start + piece.value.length - 1; i > piece.start; i--) {
        story.characters.item(i).remove();
    }
    story.characters.item(piece.start).contents = text;
}

/**
 * Наскрізний номер: заданий у лаунчері або порахований від минулого випуску.
 */
function nextTotal(line, meta) {
    if (/^\s*\d+\s*$/.test(meta.totalNumber || "")) {
        return String(Number(meta.totalNumber));
    }
    var before = Number(line.number.value);
    var now = Number(meta.issueNumber);
    // Менший номер -- почався новий рік: рахуємо, що шаблон був останнім у
    // попередньому. Про це окремо попереджаємо.
    return String(Number(line.total.value) + (now >= before ? now - before : now));
}

/**
 * Оновлює номер, наскрізний номер і дату в кожному рядку випуску ("Ти і Я"
 * має його на кожній сторінці).
 */
function updateIssueLines(doc, meta) {
    var date = parseIssueDate(meta.issueDate);
    var hasNumber = /^\s*\d+\s*$/.test(meta.issueNumber || "");
    if (!date) {
        ATTENTION.push("шапка: дату випуску не задано або не розпізнано -- лишилась стара.");
    }
    if (!hasNumber) {
        ATTENTION.push("шапка: номер випуску не задано -- лишився старий.");
    }
    if (!date && !hasNumber) {
        return;
    }

    var stories = doc.stories.everyItem().getElements();
    var updated = 0;
    var example = "";
    for (var i = 0; i < stories.length; i++) {
        var before = String(stories[i].contents);
        var line = parseIssueLine(before);
        if (!line) {
            continue;
        }
        // Справа наліво, щоб не збились позиції ще не замінених частин.
        if (date) {
            if (line.date) {
                replaceInStory(
                    stories[i], line.date,
                    (date.day < 10 ? "0" : "") + date.day + "." +
                    (date.month < 10 ? "0" : "") + date.month + "." + date.year
                );
            } else {
                replaceInStory(stories[i], line.year, date.year);
                replaceInStory(stories[i], line.month, MONTH_NAMES[date.month - 1]);
            }
        }
        if (hasNumber) {
            if (line.total) {
                replaceInStory(stories[i], line.total, nextTotal(line, meta));
                if (updated === 0 && !meta.totalNumber &&
                    Number(meta.issueNumber) < Number(line.number.value)) {
                    ATTENTION.push("шапка: номер почався з початку року -- перевірте наскрізний номер у дужках.");
                }
            }
            replaceInStory(stories[i], line.number, String(Number(meta.issueNumber)));
        }
        updated++;
        example = before + " -> " + stories[i].contents;
    }
    if (updated === 0) {
        ATTENTION.push("шапка: рядок із номером і датою випуску не знайдено.");
    } else {
        log("Шапка: оновлено рядків випуску: " + updated + " (" + example + ").");
    }
}

/**
 * Короткий опис кластера для діагностики розбіжності "кластерів != статей"
 * -- ID фрейму заголовка, його геометричні межі (у форматі InDesign
 * geometricBounds: [y1, x1, y2, x2], пункти від верхнього лівого кута
 * сторінки/розвороту) і перші ~40 символів тексту, щоб верстальниця могла
 * впізнати, якій реальній статті/сторінці належить цей фрейм -- зокрема
 * підтвердити чи спростувати підозру про фрейми "чужої" сторінки розвороту
 * (напр. фрейм зі сторінки 3, що потрапив у кластери сторінки 2).
 */
function describeClusterForLog(cluster) {
    var headlineText = "";
    try {
        headlineText = cluster.headline.item.contents;
        if (headlineText && headlineText.length > 40) {
            headlineText = headlineText.substr(0, 40) + "...";
        }
    } catch (e) {
        headlineText = "(не вдалося прочитати текст)";
    }
    var bounds = cluster.headline.bounds;
    return "id=" + cluster.headline.item.id +
        ", bounds=[" + bounds.join(", ") + "], текст=\"" + headlineText + "\"";
}

/**
 * Короткий опис БУДЬ-ЯКОГО фрейму сторінки (не лише заголовкового) для
 * діагностики розбіжності "кластерів != статей" -- показує саме роль і
 * назву стилю абзаца, розв'язані collectPageFrames, щоб було видно, чому
 * конкретний фрейм НЕ потрапив у "headline" (стиль не входить у
 * paragraph_style_roles профілю? стиль зчитався як null? роль інша?).
 */
function describeFrameForLog(frame) {
    var text = "";
    try {
        text = frame.item.contents;
        if (text && text.length > 40) {
            text = text.substr(0, 40) + "...";
        }
    } catch (e) {
        text = "(не вдалося прочитати текст)";
    }
    return "id=" + frame.item.id + ", kind=" + frame.kind + ", role=" +
        (frame.role === null ? "null" : frame.role) + ", styleName=" +
        (frame.styleName ? "\"" + frame.styleName + "\"" : "(немає)") +
        ", bounds=[" + frame.bounds.join(", ") + "], текст=\"" + text + "\"";
}

/**
 * Перетворює profiles/*.yaml `paragraph_style_roles` (роль -> назва стилю
 * або масив назв) на зворотну мапу "назва стилю -> роль" для швидкого
 * пошуку під час обходу фреймів сторінки.
 */
function buildStyleToRoleMap(paragraphStyleRoles) {
    var styleToRole = {};
    for (var role in paragraphStyleRoles) {
        if (!paragraphStyleRoles.hasOwnProperty(role)) {
            continue;
        }
        var value = paragraphStyleRoles[role];
        var styleNames = (value instanceof Array) ? value : [value];
        for (var i = 0; i < styleNames.length; i++) {
            styleToRole[styleNames[i]] = role;
        }
    }
    return styleToRole;
}

/**
 * Геометричні межі pageItem у координатах сторінки: [y0, x0, y1, x1]
 * (той самий порядок, що повертає InDesign у geometricBounds).
 */
function itemBounds(item) {
    return item.geometricBounds;
}

/**
 * Довжина перетину двох діапазонів [x0, x1]; може бути 0 або від'ємною
 * (немає перетину).
 */
function xOverlap(a0, a1, b0, b1) {
    var lo = Math.max(a0, b0);
    var hi = Math.min(a1, b1);
    return hi - lo;
}

/**
 * Fallback-класифікація ролі текстового фрейму за character-level
 * розміром шрифту (profiles/*.yaml поле `character_size_roles`) -- для
 * газет без надійної мапи `paragraph_style_roles` (наразі Духовність, див.
 * docs/architecture.md). Підтверджено лише БІНАРНИЙ поділ: "headline"
 * (переважає символів із pointSize >= headline_like_point_size_min) чи
 * "body" (переважає символів із pointSize <= body_point_size_max); якщо
 * жодна група символів не переважає (або фрейм порожній) -- повертає null,
 * не вгадуємо. Рахуємо саме символи (не абзаци/textStyleRange), щоб
 * короткий заголовок великим кеглем не програвав довшому тілу тексту
 * дрібним кеглем. Припущення (не перевірене на реальному InDesign):
 * заголовок і тіло статті лежать у РІЗНИХ текстових фреймах -- те саме
 * припущення, на якому вже стоїть уся роль-система для MIF.
 */
function resolveRoleByCharacterSize(tf, sizeRoles) {
    var bodyMax = sizeRoles.body_point_size_max;
    var headlineMin = sizeRoles.headline_like_point_size_min;
    if (typeof bodyMax !== "number" || typeof headlineMin !== "number") {
        return null;
    }

    var bodyChars = 0;
    var headlineChars = 0;
    try {
        var ranges = tf.parentStory.textStyleRanges.everyItem().getElements();
        for (var i = 0; i < ranges.length; i++) {
            var size = ranges[i].pointSize;
            var len = ranges[i].characters.length;
            if (size <= bodyMax) {
                bodyChars += len;
            } else if (size >= headlineMin) {
                headlineChars += len;
            }
        }
    } catch (e) {
        return null;
    }

    if (headlineChars === 0 && bodyChars === 0) {
        return null;
    }
    return headlineChars > bodyChars ? "headline" : "body";
}

/**
 * Збирає всі текстові й графічні фрейми, розміщені на цій сторінці (сама
 * модель InDesign вже коректно прив'язує елементи до сторінки -- фрейми з
 * монтажного столу в page.* не потрапляють). Повертає масив
 * {item, kind, role, bounds, styleName, paragraphCount}; role може бути null
 * (фрейм ігнорується групуванням, але лишається для діагностики).
 *
 * Роль тут означає лише "чим фрейм ПОЧИНАЄТЬСЯ". Чи містить він цілу статтю,
 * вирішує frameHoldsBody().
 */
function collectPageFrames(page, ctx) {
    var frames = [];
    var seenStories = {};

    var textFrames = page.textFrames.everyItem().getElements();
    for (var i = 0; i < textFrames.length; i++) {
        var tf = textFrames[i];
        var role = null;
        var styleName = null;
        var paragraphCount = 0;
        try {
            // Зв'язані (threaded) фрейми мають одну спільну історію -- беремо
            // лише перший, інакше та сама стаття порахувалась би двічі.
            var storyKey = "s" + tf.parentStory.id;
            if (seenStories[storyKey]) {
                continue;
            }
            seenStories[storyKey] = true;

            paragraphCount = tf.parentStory.paragraphs.length;
            if (paragraphCount > 0) {
                var first = describeParagraph(tf.parentStory.paragraphs.item(0));
                styleName = first.styleName;
                role = ctx.styleToRole[styleName] || null;
                if (role === "body" && ctx.inlineHeadlineMin !== null &&
                    first.pointSize >= ctx.inlineHeadlineMin) {
                    role = "headline";
                }
            }
        } catch (e) {
            role = null;
        }
        if (role === null && ctx.sizeRoles) {
            role = resolveRoleByCharacterSize(tf, ctx.sizeRoles);
        }
        frames.push({
            item: tf,
            kind: "text",
            role: role,
            bounds: itemBounds(tf),
            styleName: styleName,
            paragraphCount: paragraphCount
        });
    }

    var photoCandidates = [].concat(
        page.rectangles.everyItem().getElements(),
        page.polygons.everyItem().getElements(),
        page.ovals.everyItem().getElements()
    );
    for (var j = 0; j < photoCandidates.length; j++) {
        var shape = photoCandidates[j];
        var hasImage = false;
        try {
            hasImage = shape.allGraphics.length > 0;
        } catch (e2) {
            hasImage = false;
        }
        if (hasImage) {
            frames.push({ item: shape, kind: "photo", role: "photo", bounds: itemBounds(shape) });
        }
    }

    return frames;
}

/**
 * Роль "kicker_or_page_badge" (стиль Zag_small у MIF) позначає і рубрику чи
 * номер сторінки (завжди ОДИН абзац), і заголовок цілої статті в тому самому
 * фреймі (завжди КІЛЬКА абзаців). Розрізняємо за кількістю абзаців.
 */
var COMBO_ELIGIBLE_ROLE = "kicker_or_page_badge";
var COMBO_MIN_PARAGRAPHS = 2;

function startsArticle(frame) {
    if (frame.kind !== "text") {
        return false;
    }
    return frame.role === "headline" ||
        (frame.role === COMBO_ELIGIBLE_ROLE && frame.paragraphCount >= COMBO_MIN_PARAGRAPHS);
}

/**
 * Групує фрейми сторінки навколо кожного заголовка (див.
 * docs/architecture.md, "Групування кількох статей..."). Повертає
 * {clusters, unclaimed}: кластери у порядку читання (згори вниз, потім зліва
 * направо), і текстові фрейми ліда/тіла, що не дістались жодному заголовку.
 */
function findArticleClusters(page, ctx) {
    var frames = collectPageFrames(page, ctx);

    var headlines = [];
    for (var i = 0; i < frames.length; i++) {
        if (startsArticle(frames[i])) {
            headlines.push(frames[i]);
        }
    }
    headlines.sort(function (a, b) {
        if (a.bounds[0] !== b.bounds[0]) {
            return a.bounds[0] - b.bounds[0];
        }
        return a.bounds[1] - b.bounds[1];
    });

    var clusters = [];
    for (var h = 0; h < headlines.length; h++) {
        clusters.push({ headline: headlines[h], members: [] });
    }

    var unclaimed = [];
    for (var f = 0; f < frames.length; f++) {
        var frame = frames[f];
        if (frame.role === null || startsArticle(frame)) {
            continue;
        }
        var candidates = [];
        for (var c = 0; c < headlines.length; c++) {
            if (headlines[c].bounds[0] <= frame.bounds[0] + 1) {
                candidates.push(c);
            }
        }
        if (candidates.length === 0) {
            if (frame.role === "lead_intro" || frame.role === "body") {
                unclaimed.push(frame);
            }
            continue; // немає заголовка вище -- не вгадуємо
        }
        var sameColumn = [];
        for (var k = 0; k < candidates.length; k++) {
            var hl = headlines[candidates[k]];
            if (xOverlap(hl.bounds[1], hl.bounds[3], frame.bounds[1], frame.bounds[3]) > 0) {
                sameColumn.push(candidates[k]);
            }
        }
        var pool = sameColumn.length > 0 ? sameColumn : candidates;
        var bestIdx = pool[0];
        for (var p = 1; p < pool.length; p++) {
            if (headlines[pool[p]].bounds[0] > headlines[bestIdx].bounds[0]) {
                bestIdx = pool[p];
            }
        }
        clusters[bestIdx].members.push(frame);
    }

    return { clusters: clusters, unclaimed: unclaimed };
}

/**
 * Знаходить перший member-фрейм з заданою роллю (напр. "photo",
 * "lead_intro" чи "body") у кластері, або null.
 */
function findMemberByRole(cluster, role) {
    for (var i = 0; i < cluster.members.length; i++) {
        if (cluster.members[i].role === role) {
            return cluster.members[i];
        }
    }
    return null;
}

/**
 * Повертає першу назву стилю для заданої ролі з profiles/*.yaml
 * `paragraph_style_roles` (значення може бути рядком або масивом назв) --
 * або null, якщо роль не задана чи мапа відсутня.
 */
function firstStyleNameForRole(paragraphStyleRoles, role) {
    if (!paragraphStyleRoles || typeof paragraphStyleRoles !== "object") {
        return null;
    }
    var value = paragraphStyleRoles[role];
    if (!value) {
        return null;
    }
    return (value instanceof Array) ? (value.length > 0 ? value[0] : null) : value;
}

/**
 * Усе, що функціям верстки потрібно знати про газету, в одному об'єкті.
 */
function buildContext(doc, plan) {
    var styleRoles = plan.paragraph_style_roles;
    var hasStyleRoles = !!styleRoles && typeof styleRoles === "object";
    var sizeRoles = plan.character_size_roles;
    var hasSizeRoles = !!sizeRoles && typeof sizeRoles === "object" &&
        typeof sizeRoles.body_point_size_max === "number" &&
        typeof sizeRoles.headline_like_point_size_min === "number";
    return {
        doc: doc,
        plan: plan,
        styleRoles: hasStyleRoles ? styleRoles : null,
        styleToRole: hasStyleRoles ? buildStyleToRoleMap(styleRoles) : {},
        sizeRoles: hasSizeRoles ? sizeRoles : null,
        inlineHeadlineMin: typeof plan.inline_headline_min_point_size === "number"
            ? plan.inline_headline_min_point_size : null,
        minScale: plan.min_horizontal_scale || 97,
        maxScale: plan.max_horizontal_scale || 102,
        subheadlineSample: null
    };
}

// ---------------------------------------------------------------------------
// Форматування: беремо за зразок абзаци самого шаблону.
//
// Верстальниця оформлює текст не лише стилями, а й локальними змінами поверх
// них (у MIF тіло -- "Text" 9 pt Narrow, підзаголовок -- той самий "Text", але
// Narrow Bold великими літерами). Тому перед заміною тексту запам'ятовуємо,
// як у ЦЬОМУ фреймі виглядають заголовок, лід, тіло й підзаголовок, а після
// заміни скидаємо старе форматування і ставимо запам'ятоване за роллю абзацу.
// Без скидання InDesign лишає старе форматування на старих позиціях символів:
// заголовок "зменшувався" посередині, у прогнозі рожевіли випадкові слова.
// ---------------------------------------------------------------------------

var PARAGRAPH_FORMAT_PROPS = [
    "justification", "spanColumnType", "spanSplitColumnCount", "firstLineIndent",
    "leftIndent", "rightIndent", "spaceBefore", "spaceAfter", "hyphenation"
];
// appliedFont -- перед fontStyle: зміна гарнітури скидає накреслення.
var CHARACTER_FORMAT_PROPS = [
    "appliedFont", "fontStyle", "pointSize", "leading", "capitalization",
    "horizontalScale", "verticalScale", "tracking", "fillColor", "fillTint"
];

/**
 * Найдовший однорідно оформлений фрагмент абзацу -- він і показує, як абзац
 * виглядає "загалом" (перші слова тіла часто виділені жирним).
 */
function mainRange(paragraph) {
    var ranges = paragraph.textStyleRanges.everyItem().getElements();
    var best = null;
    for (var i = 0; i < ranges.length; i++) {
        if (best === null || String(ranges[i].contents).length > String(best.contents).length) {
            best = ranges[i];
        }
    }
    return best;
}

function describeParagraph(paragraph) {
    var range = mainRange(paragraph);
    return {
        paragraph: paragraph,
        range: range,
        styleName: paragraph.appliedParagraphStyle.name,
        length: String(paragraph.contents).replace(/\s+$/, "").length,
        pointSize: range ? range.pointSize : 0,
        isBoldCaps: !!range && /bold/i.test(String(range.fontStyle)) &&
            range.capitalization === Capitalization.ALL_CAPS
    };
}

function readProps(source, names) {
    var values = {};
    for (var i = 0; i < names.length; i++) {
        try {
            values[names[i]] = source[names[i]];
        } catch (e) {
            // Властивість недоступна для цього абзацу -- лишиться зі стилю.
        }
    }
    return values;
}

function captureFormat(info) {
    return {
        style: info.paragraph.appliedParagraphStyle,
        paragraph: readProps(info.paragraph, PARAGRAPH_FORMAT_PROPS),
        character: readProps(info.range, CHARACTER_FORMAT_PROPS)
    };
}

/**
 * Роль абзацу ВСЕРЕДИНІ фрейму статті. Підзаголовок розпізнається або за
 * стилем із профілю, або як абзац тіла, набраний жирним великими літерами.
 */
function paragraphRole(info, ctx) {
    var role = ctx.styleToRole[info.styleName] || null;
    if (role === "body") {
        if (ctx.inlineHeadlineMin !== null && info.pointSize >= ctx.inlineHeadlineMin) {
            return "headline";
        }
        if (info.isBoldCaps) {
            return "subheadline";
        }
    }
    return role;
}

/**
 * Зразки оформлення з фрейму ДО заміни тексту: {first, lead_intro, body,
 * subheadline}; відсутні -- null. "first" -- найперший непорожній абзац. За
 * зразок тіла беремо найдовший абзац тіла.
 */
function sampleFormats(item, ctx) {
    var samples = { first: null, lead_intro: null, body: null, subheadline: null };
    var paragraphs = item.parentStory.paragraphs;
    var bodyLength = -1;
    var profileSubheadline = null;
    for (var i = 0; i < paragraphs.length; i++) {
        var info = describeParagraph(paragraphs.item(i));
        if (info.length === 0 || !info.range) {
            continue;
        }
        if (samples.first === null) {
            samples.first = captureFormat(info);
        }
        var role = paragraphRole(info, ctx);
        if (role === "lead_intro" && samples.lead_intro === null) {
            samples.lead_intro = captureFormat(info);
        } else if (role === "body" && info.length > bodyLength) {
            samples.body = captureFormat(info);
            bodyLength = info.length;
        } else if (role === "subheadline") {
            // Те, як верстальниця робить насправді, важливіше за стиль профілю.
            if (info.isBoldCaps && samples.subheadline === null) {
                samples.subheadline = captureFormat(info);
            } else if (profileSubheadline === null) {
                profileSubheadline = captureFormat(info);
            }
        }
    }
    if (samples.subheadline === null) {
        samples.subheadline = profileSubheadline;
    }
    return samples;
}

/**
 * Чи лежить у фреймі, крім першого абзацу, ще й текст статті (лід, тіло чи
 * підзаголовки). Другий рядок заголовка сюди не рахується.
 */
function frameHoldsBody(frame, ctx) {
    var paragraphs = frame.item.parentStory.paragraphs;
    for (var i = 1; i < paragraphs.length; i++) {
        var info = describeParagraph(paragraphs.item(i));
        var role = info.length > 0 ? paragraphRole(info, ctx) : null;
        if (role === "lead_intro" || role === "body" || role === "subheadline") {
            return true;
        }
    }
    return false;
}

/**
 * Шукає в документі зразок підзаголовка для фреймів, де минулого разу
 * підзаголовків не було. Викликається до будь-яких змін.
 */
function findSubheadlineSample(ctx) {
    var pages = ctx.plan.pages;
    for (var i = 0; i < pages.length; i++) {
        if (pages[i].status !== "planned") {
            continue;
        }
        var frames = ctx.doc.pages.item(pages[i].page - 1).textFrames.everyItem().getElements();
        for (var f = 0; f < frames.length; f++) {
            var sample = sampleFormats(frames[f], ctx).subheadline;
            if (sample) {
                return sample;
            }
        }
    }
    return null;
}

function applyFormat(paragraph, format, ctx) {
    paragraph.applyParagraphStyle(format.style, true);
    try {
        // Перший символьний стиль документа -- завжди "[None]".
        paragraph.applyCharacterStyle(ctx.doc.characterStyles.item(0));
        paragraph.clearOverrides();
    } catch (e) {
        // Немає чого скидати.
    }
    var groups = [format.paragraph, format.character];
    for (var g = 0; g < groups.length; g++) {
        for (var name in groups[g]) {
            if (!groups[g].hasOwnProperty(name)) {
                continue;
            }
            try {
                paragraph[name] = groups[g][name];
            } catch (e2) {
                // Одна недоступна властивість (напр. шрифт, якого немає на
                // машині) не повинна зупиняти решту оформлення.
            }
        }
    }
}

/**
 * Формат за замовчуванням, коли зразка немає: просто стиль ролі з профілю.
 */
function profileFormat(role, ctx) {
    var name = firstStyleNameForRole(ctx.styleRoles, role);
    if (!name) {
        return null;
    }
    var style = ctx.doc.paragraphStyles.itemByName(name);
    return style.isValid ? { style: style, paragraph: {}, character: {} } : null;
}

/**
 * Замінює весь вміст фрейму абзацами "parts" ([{role, text}]) і оформлює
 * кожен за його роллю.
 *
 * Лід без зразка у фреймі оформлюється як тіло: у таких фреймах (короткі
 * статті MIF) верстальниця й сама не виділяє лід.
 */
function insertParts(item, parts, ctx) {
    var samples = sampleFormats(item, ctx);
    var body = samples.body || profileFormat("body", ctx) || samples.first;
    var formats = {
        headline: samples.first,
        lead_intro: samples.lead_intro || body,
        body: body,
        subheadline: samples.subheadline || ctx.subheadlineSample ||
            profileFormat("subheadline", ctx) || body
    };

    var texts = [];
    for (var i = 0; i < parts.length; i++) {
        texts.push(parts[i].text);
    }
    var story = item.parentStory;
    story.contents = texts.join("\r");
    for (var p = 0; p < parts.length; p++) {
        if (formats[parts[p].role]) {
            applyFormat(story.paragraphs.item(p), formats[parts[p].role], ctx);
        }
    }
}

/**
 * Якщо текст не поміщається, підтискає Horizontal Scale ліда, тіла й
 * підзаголовків крок за кроком до нижньої межі з плану (97%). Заголовок не
 * чіпаємо: у нього власний, значно вужчий масштаб (у MIF 72-90%), і межі
 * 97-102% лише розтягнули б його. Повертає true, якщо текст поміщається.
 */
function fitFrameText(item, parts, ctx) {
    for (var scale = ctx.maxScale - 1; item.overflows && scale >= ctx.minScale; scale--) {
        narrowText(item, parts, scale);
    }
    return !item.overflows;
}

/**
 * Звужує до scale все, що ширше, крім заголовка.
 */
function narrowText(item, parts, scale) {
    var paragraphs = item.parentStory.paragraphs;
    for (var i = 0; i < parts.length; i++) {
        if (parts[i].role !== "headline" && paragraphs.item(i).horizontalScale > scale) {
            paragraphs.item(i).horizontalScale = scale;
        }
    }
}

/**
 * Лід, тіло й підзаголовки статті як список абзаців для insertParts.
 */
function bodyParts(article, includeLead) {
    var parts = [];
    if (includeLead && article.lead) {
        parts.push({ role: "lead_intro", text: article.lead });
    }
    if (article.body) {
        var isSubheading = {};
        var indices = article.subheading_indices || [];
        for (var i = 0; i < indices.length; i++) {
            isSubheading["p" + indices[i]] = true;
        }
        var paragraphs = String(article.body).split("\n");
        for (var p = 0; p < paragraphs.length; p++) {
            if (!/\S/.test(paragraphs[p])) {
                continue; // порожній абзац InDesign не рахує окремим, якщо він останній
            }
            parts.push({
                role: isSubheading["p" + p] ? "subheadline" : "body",
                text: paragraphs[p]
            });
        }
    }
    return parts;
}

function headlinePart(article) {
    return { role: "headline", text: article.title };
}

function noteAttention(pageNumber, message) {
    ATTENTION.push("стор. " + pageNumber + ": " + message);
    log("[Рівень 2] Сторінка " + pageNumber + ": УВАГА -- " + message);
}

/**
 * Застосовує підтверджене верстальницею правило чергування шрифту
 * заголовка (див. profiles/ty_i_ya.yaml, поле headline_font_alternation):
 * сусідні статті на одній сторінці отримують почергово різний шрифт із
 * "fonts" (за порядком читання -- той самий порядок кластерів, що й у
 * findArticleClusters/applyArticlesToPage). "articleIndex" -- 0-базований
 * індекс статті В МЕЖАХ ЦІЄЇ СТОРІНКИ (не всього номера), бо чергування
 * підтверджено саме "на одній сторінці".
 *
 * Захисний принцип: якщо правило не підтверджено (`confirmed !== true`),
 * не задано, чи задано менше 2 шрифтів -- нічого не робить. Якщо потрібний
 * шрифт не встановлено на цій машині -- лише пише попередження в лог і не
 * чіпає фрейм (не підставляємо інший шрифт замість нього).
 */
function applyHeadlineFontAlternation(item, plan, articleIndex, pageNumber, slug) {
    var alternation = plan.headline_font_alternation;
    if (!alternation || alternation.confirmed !== true) {
        return;
    }
    var fonts = alternation.fonts;
    if (!fonts || fonts.length < 2) {
        return;
    }

    var fontName = fonts[articleIndex % fonts.length];
    var font = app.fonts.itemByName(fontName);
    if (!font.isValid) {
        log(
            "[Рівень 2] Сторінка " + pageNumber + ", стаття '" + slug + "': шрифт '" + fontName +
            "' для чергування заголовка не знайдено на цій машині -- пропущено без змін."
        );
        return;
    }

    try {
        // Лише ПЕРШИЙ абзац: у фреймі може лежати вся стаття.
        var headlineRange = item.paragraphs.item(0).texts[0];
        headlineRange.appliedFont = font;
        try {
            headlineRange.fontStyle = "Bold";
        } catch (styleErr) {
            log(
                "[Рівень 2] Сторінка " + pageNumber + ", стаття '" + slug + "': шрифт '" + fontName +
                "' встановлено, але стиль 'Bold' для нього недоступний (" + styleErr + ")."
            );
        }
        log(
            "[Рівень 2] Сторінка " + pageNumber + ", стаття '" + slug +
            "': шрифт заголовка встановлено на '" + fontName + "' (чергування, позиція " +
            articleIndex + " на сторінці)."
        );
    } catch (e) {
        log(
            "[Рівень 2] Сторінка " + pageNumber + ", стаття '" + slug +
            "': НЕ вдалося застосувати шрифт '" + fontName + "' (" + e + ")."
        );
    }
}

/**
 * Лінійний пошук елемента сторінки за точним числовим "id" (scripting
 * property порядкового номера елемента, не Self ID з IDML-файлу напряму --
 * hex-рядок з profiles/mif.yaml.page1_layout переводиться в число викликом
 * коду, що використовує цю функцію, через parseInt(hexId, 16)).
 *
 * Свідомо НЕ використовує itemByID() -- семантика цього методу (чи він
 * шукає по всьому документу, чи лише в межах сторінки/розвороту виклику, і
 * як реагує на відсутній ID) не перевірена (немає InDesign у середовищі
 * розробки цього проєкту), тож обрано консервативніший, самоочевидний
 * підхід: пройтися по колекціях сторінки й порівняти .id напряму.
 */
function findByExactId(page, numericId) {
    var collections = [
        page.textFrames.everyItem().getElements(),
        page.rectangles.everyItem().getElements(),
        page.polygons.everyItem().getElements(),
        page.ovals.everyItem().getElements()
    ];
    for (var c = 0; c < collections.length; c++) {
        var collection = collections[c];
        for (var i = 0; i < collection.length; i++) {
            if (collection[i].id === numericId) {
                return collection[i];
            }
        }
    }
    return null;
}

/**
 * Знаходить першу статтю з заданою роллю (role, напр. "main" чи
 * "storm_forecast" -- див. planner._plan_page1_special) серед статей
 * сторінки, або null.
 */
function findArticleByRole(articles, role) {
    for (var i = 0; i < articles.length; i++) {
        if (articles[i].role === role) {
            return articles[i];
        }
    }
    return null;
}

/**
 * Переприв'язує фото у фреймі на файл статті. Якщо статті фото не надали,
 * старе лишається на місці, тож про це обов'язково попереджаємо.
 */
function replacePhoto(frameItem, article, pageNumber) {
    if (!article.image_path) {
        noteAttention(
            pageNumber, "для статті '" + article.slug + "' немає фото -- у фреймі лишилось СТАРЕ фото."
        );
        return;
    }
    try {
        frameItem.allGraphics[0].itemLink.relink(new File(article.image_path));
        fillPhotoFrame(frameItem);
        log(
            "[Рівень 2] Сторінка " + pageNumber + ", стаття '" + article.slug +
            "': фото переприв'язано на " + article.image_path + "."
        );
    } catch (e) {
        noteAttention(
            pageNumber, "не вдалося замінити фото статті '" + article.slug + "' (" + e + ")."
        );
    }
}

/**
 * Знаходить фіксований фрейм сторінки 1 за hex ID з page1_layout, або null
 * (з попередженням).
 */
function findPage1Frame(page, hexId, label, pageNumber) {
    var numericId = parseInt(hexId, 16);
    var frame = isNaN(numericId) ? null : findByExactId(page, numericId);
    if (!frame) {
        noteAttention(pageNumber, "фрейм '" + label + "' (id " + hexId + ") не знайдено -- пропущено.");
    }
    return frame;
}

function fillPage1Frame(page, hexId, parts, label, pageNumber, ctx) {
    var frame = findPage1Frame(page, hexId, label, pageNumber);
    if (!frame) {
        return;
    }
    insertParts(frame, parts, ctx);
    if (!fitFrameText(frame, parts, ctx)) {
        noteAttention(pageNumber, label + " -- текст не поміщається у фрейм.");
    }
}

/**
 * Чи стоять заголовок, фото й текст головної статті одне під одним, і чи
 * немає між ними нічого чужого -- тобто чи безпечно рухати межі між ними.
 */
function isPage1Column(page, headline, photo, body) {
    var top = itemBounds(headline);
    var middle = itemBounds(photo);
    var bottom = itemBounds(body);
    if (top[2] > middle[0] + LAYOUT_TOLERANCE || middle[2] > bottom[0] + LAYOUT_TOLERANCE) {
        return false;
    }
    var own = {};
    var items = [headline, photo, body];
    for (var i = 0; i < items.length; i++) {
        own["i" + items[i].id] = true;
        if (isLocked(items[i])) {
            return false;
        }
    }
    var area = [top[0], bottom[1], bottom[2], bottom[3]];
    var all = page.pageItems.everyItem().getElements();
    for (i = 0; i < all.length; i++) {
        if (!own["i" + all[i].id] && !isHidden(all[i]) && boundsOverlap(solidBounds(all[i]), area)) {
            return false;
        }
    }
    return true;
}

/**
 * Головна стаття сторінки 1: заголовок, під ним фото на всю ширину, під ним
 * текст. Якщо тексту затісно, фото підрізається по висоті, а в крайньому разі
 * прибирається.
 */
function applyPage1Main(page, layout, article, pageNumber, ctx) {
    var photo = findPage1Frame(page, layout.main_photo_frame_id, "головне фото", pageNumber);
    var headline = findPage1Frame(
        page, layout.main_headline_frame_id, "заголовок головної статті", pageNumber
    );
    var body = findPage1Frame(page, layout.main_body_frame_id, "текст головної статті", pageNumber);
    var titleParts = [headlinePart(article)];
    var textParts = bodyParts(article, true);

    if (photo) {
        replacePhoto(photo, article, pageNumber);
    }
    if (headline) {
        insertParts(headline, titleParts, ctx);
    }
    if (body) {
        insertParts(body, textParts, ctx);
    }
    if (photo && headline && body && isPage1Column(page, headline, photo, body)) {
        sharePage1Column(headline, photo, body, function () {
            narrowText(body, textParts, ctx.minScale);
        }, article, pageNumber);
    }
    if (headline && !fitFrameText(headline, titleParts, ctx)) {
        noteAttention(pageNumber, "заголовок головної статті -- текст не поміщається у фрейм.");
    }
    if (body && !fitFrameText(body, textParts, ctx)) {
        noteAttention(pageNumber, "текст головної статті -- текст не поміщається у фрейм.");
    }
}

function sharePage1Column(headline, photo, body, narrowBody, article, pageNumber) {
    var top = itemBounds(headline)[0];
    var bottom = itemBounds(body)[2];
    var photoBox = itemBounds(photo);
    var photoHeight = photoBox[2] - photoBox[0];
    var gapAbove = photoBox[0] - itemBounds(headline)[2];
    var gapBelow = itemBounds(body)[0] - photoBox[2];

    var restoreWrap = suspendWrap([photo]);
    var titleHeight, textHeight;
    try {
        titleHeight = settleHeight(headline, (bottom - top) / 2);
        var forText = bottom - top - titleHeight - gapAbove - gapBelow;
        body.move(undefined, [0, top - itemBounds(body)[0]]);
        textHeight = neededHeight(body, bottom - top);
        if (textHeight > forText - photoHeight) {
            narrowBody();
            textHeight = neededHeight(body, bottom - top);
        }
    } finally {
        restoreWrap();
    }

    var newHeight = Math.min(photoHeight, forText - textHeight);
    var textTop;
    if (newHeight < photoHeight * MIN_PAGE1_PHOTO_SHARE) {
        photo.remove();
        textTop = top + titleHeight + gapAbove;
        noteAttention(
            pageNumber, "текст не поміщався, тому прибрано ГОЛОВНЕ фото" +
            (article.image_path ? " (" + fileName(article.image_path) + ")." : ".")
        );
    } else {
        var photoTop = top + titleHeight + gapAbove;
        photo.geometricBounds = [photoTop, photoBox[1], photoTop + newHeight, photoBox[3]];
        textTop = photoTop + newHeight + gapBelow;
        if (newHeight < photoHeight) {
            fillPhotoFrame(photo);
            noteAttention(
                pageNumber, "головне фото підрізано по висоті до " +
                Math.round(100 * newHeight / photoHeight) + "%, щоб помістився текст."
            );
        }
    }
    var box = itemBounds(body);
    body.geometricBounds = [textTop, box[1], bottom, box[3]];
}

/**
 * Спеціальна обробка сторінки 1 МІФ (status="planned_page1_special"). На
 * відміну від сторінок 2-7 тут не геометричне групування, а фіксовані IDML
 * Self ID з profiles/mif.yaml.page1_layout: на сторінці ~38 текстових фреймів
 * (шапка, штрих-код, анонси інших сторінок), для яких групування не підходить.
 *
 *   - роль "main" -- велике фото, заголовок, і лід + тіло в одному фреймі;
 *   - роль "storm_forecast" -- заголовок, лід і тіло в одному фреймі, що вже
 *     має кольоровий фон у шаблоні.
 * "Народні прикмети" СВІДОМО лишаються ручною роботою (див. profiles/mif.yaml).
 */
function applyMifPage1Special(page, pagePlan, ctx) {
    var layout = ctx.plan.page1_layout;
    if (!layout) {
        log("[Рівень 2, стор." + pagePlan.page + "] page1_layout відсутній у плані -- пропущено.");
        SKIPPED_PAGES.push(pagePlan.page + " (немає page1_layout у плані)");
        return;
    }

    var mainArticle = findArticleByRole(pagePlan.articles, "main");
    if (mainArticle && mainArticle.title && mainArticle.body) {
        applyPage1Main(page, layout, mainArticle, pagePlan.page, ctx);
    } else {
        noteAttention(pagePlan.page, "немає повного тексту головної статті -- її не змінено.");
    }

    var stormArticle = findArticleByRole(pagePlan.articles, "storm_forecast");
    if (stormArticle && stormArticle.title && (stormArticle.lead || stormArticle.body)) {
        fillPage1Frame(
            page, layout.storm_forecast_frame_id,
            [headlinePart(stormArticle)].concat(bodyParts(stormArticle, true)),
            "прогноз магнітних бур", pagePlan.page, ctx
        );
    } else {
        noteAttention(pagePlan.page, "немає тексту прогнозу магнітних бур -- його не змінено.");
    }

    for (var i = 0; i < pagePlan.articles.length; i++) {
        if (!pagePlan.articles[i].role) {
            noteAttention(
                pagePlan.page, "статтю '" + pagePlan.articles[i].title + "' треба поставити вручну."
            );
        }
    }
}

/**
 * Вирішує, що куди вставити для однієї статті. Повертає список
 * {frame, parts} -- або null, якщо шаблон не має місця для тексту статті
 * (тоді не чіпаємо нічого: краще ціла стара стаття, ніж половина нової).
 */
function planArticleFill(cluster, article, ctx) {
    var headline = cluster.headline;
    if (frameHoldsBody(headline, ctx)) {
        return [{ frame: headline, parts: [headlinePart(article)].concat(bodyParts(article, true)) }];
    }
    var lead = findMemberByRole(cluster, "lead_intro");
    var body = findMemberByRole(cluster, "body");
    var fills = [{ frame: headline, parts: [headlinePart(article)] }];
    if (lead && body) {
        if (article.lead) {
            fills.push({ frame: lead, parts: [{ role: "lead_intro", text: article.lead }] });
        }
        fills.push({ frame: body, parts: bodyParts(article, false) });
        return fills;
    }
    if (lead || body) {
        fills.push({ frame: lead || body, parts: bodyParts(article, true) });
        return fills;
    }
    return null;
}

// ---------------------------------------------------------------------------
// Фото: зменшити, потім прибрати, потім попросити людину (docs/requirements.md,
// розд. 4). Нижня межа розміру -- найменші фото, які верстальниця ставила до
// статей у MIF 7-10 (висота від 86 pt, ширина від 130 pt).
// ---------------------------------------------------------------------------

var MIN_PHOTO_HEIGHT = 85;
var MIN_PHOTO_WIDTH = 130;
// Головне фото сторінки 1 стоїть на всю ширину колонки, тому його лише
// підрізають по висоті -- не більш як до цієї частки.
var MIN_PAGE1_PHOTO_SHARE = 0.5;

function fileName(path) {
    return String(path).replace(/^.*[\\\/]/, "");
}

/**
 * Заповнює фрейм зображенням без спотворення, зайве обрізається порівну.
 */
function fillPhotoFrame(item) {
    item.fit(FitOptions.FILL_PROPORTIONALLY);
    item.fit(FitOptions.CENTER_CONTENT);
}

/**
 * Опис фото для зменшення: початковий розмір, межа, край, що лишається на
 * місці. Фото верстальниці майже завжди притулені правим краєм до колонки,
 * тож рухаємо лівий -- хіба що фото стоїть біля лівого краю тексту.
 */
function describePhoto(item, textItem, article, isOld) {
    var b = itemBounds(item);
    var width = b[3] - b[1];
    var height = b[2] - b[0];
    return {
        item: item,
        article: article,
        isOld: isOld,
        width: width,
        height: height,
        keepLeft: Math.abs(b[1] - itemBounds(textItem)[1]) < 5,
        minPercent: Math.min(
            100, Math.ceil(100 * Math.max(MIN_PHOTO_HEIGHT / height, MIN_PHOTO_WIDTH / width))
        ),
        percent: 100
    };
}

function scalePhoto(photo, percent) {
    percent = Math.max(percent, photo.minPercent);
    if (percent === photo.percent) {
        return;
    }
    var b = itemBounds(photo.item);
    var width = photo.width * percent / 100;
    photo.item.geometricBounds = [
        b[0],
        photo.keepLeft ? b[1] : b[3] - width,
        b[0] + photo.height * percent / 100,
        photo.keepLeft ? b[1] + width : b[3]
    ];
    photo.percent = percent;
}

function scalePhotos(photos, percent) {
    for (var i = 0; i < photos.length; i++) {
        scalePhoto(photos[i], percent);
    }
}

/**
 * Звільняє місце для тексту за рахунок фото. fits() каже, чи все вже
 * поміщається; removePhoto(photo) прибирає фото з документа.
 *
 * Спершу зникають старі фото без заміни, далі всі фото зменшуються однаково --
 * рівно настільки, наскільки треба. Якщо й найменших замало, прибирається
 * найменше фото, решта повертається до повного розміру, і все спочатку.
 */
function makeRoomWithPhotos(photos, fits, removePhoto, pageNumber) {
    function drop(index) {
        var photo = photos.splice(index, 1)[0];
        removePhoto(photo);
        noteAttention(
            pageNumber, "текст не поміщався, тому прибрано " + (photo.isOld
                ? "старе фото біля статті '" + photo.article.slug + "'."
                : "фото статті '" + photo.article.slug + "' (" + fileName(photo.article.image_path) + ").")
        );
    }

    for (var i = photos.length - 1; i >= 0; i--) {
        if (photos[i].isOld) {
            drop(i);
            if (fits()) {
                return true;
            }
        }
    }

    while (photos.length > 0) {
        scalePhotos(photos, 0); // кожне -- до власної межі
        if (fits()) {
            var low = 0; // тут поміщається
            var high = 100; // тут -- ні
            while (high - low > 1) {
                var middle = Math.floor((low + high) / 2);
                scalePhotos(photos, middle);
                if (fits()) {
                    low = middle;
                } else {
                    high = middle;
                }
            }
            scalePhotos(photos, low);
            for (i = 0; i < photos.length; i++) {
                if (photos[i].percent < 100) {
                    fillPhotoFrame(photos[i].item);
                    noteAttention(
                        pageNumber, "фото статті '" + photos[i].article.slug + "' зменшено до " +
                        photos[i].percent + "%, щоб помістився текст."
                    );
                }
            }
            return fits();
        }
        var smallest = 0;
        for (i = 1; i < photos.length; i++) {
            if (photos[i].width * photos[i].height <
                photos[smallest].width * photos[smallest].height) {
                smallest = i;
            }
        }
        drop(smallest);
        scalePhotos(photos, 100);
        if (fits()) {
            return true;
        }
    }
    return false;
}

function boundsOverlap(a, b) {
    return Math.min(a[2], b[2]) - Math.max(a[0], b[0]) > LAYOUT_TOLERANCE &&
        xOverlap(a[1], a[3], b[1], b[3]) > LAYOUT_TOLERANCE;
}

/**
 * Прибирає фото і з документа, і з опису місця та кластера.
 */
function forgetPhoto(item, slot, cluster) {
    var i;
    for (i = cluster.members.length - 1; i >= 0; i--) {
        if (cluster.members[i].item === item) {
            cluster.members.splice(i, 1);
        }
    }
    if (slot) {
        for (i = slot.photos.length - 1; i >= 0; i--) {
            if (slot.photos[i] === item) {
                slot.photos.splice(i, 1);
            }
        }
    }
    item.remove();
}

/**
 * Попереджає про старі фото, що дожили до кінця верстки сторінки.
 */
function reportOldPhotos(cluster, article, pagePlan) {
    var unused = pagePlan.unused_photos || [];
    for (var i = 0; i < cluster.members.length; i++) {
        if (cluster.members[i].kind === "photo" && (!article.image_path ||
            cluster.members[i].item !== findMemberByRole(cluster, "photo").item)) {
            noteAttention(
                pagePlan.page, "для статті '" + article.slug + "' немає фото -- у фреймі " +
                "лишилось СТАРЕ фото." + (unused.length > 0
                    ? " Невикористані файли цієї сторінки: " + unused.join(", ") + "." : "")
            );
        }
    }
}

/**
 * Ставить нові фото й вирішує долю старих. Старе фото без заміни прибирається,
 * але лише якщо скрипт розуміє сторінку (є slot) і в папці немає
 * невикористаних фото: інакше, найімовірніше, просто не збіглася назва файлу,
 * і фрейм ще знадобиться. Повертає описи фото, що лишились.
 */
function updatePhotos(cluster, slot, article, pagePlan) {
    var kept = [];
    var textItem = slot ? bodyPiece(slot) : cluster.headline.item;
    var unused = pagePlan.unused_photos || [];
    var members = cluster.members.slice(0);
    var placed = false;
    for (var i = 0; i < members.length; i++) {
        if (members[i].kind !== "photo") {
            continue;
        }
        var item = members[i].item;
        if (!placed && article.image_path) {
            placed = true;
            replacePhoto(item, article, pagePlan.page);
            kept.push(describePhoto(item, textItem, article, false));
        } else if (slot && unused.length === 0) {
            forgetPhoto(item, slot, cluster);
            noteAttention(
                pagePlan.page, "прибрано старе фото біля статті '" + article.slug +
                "': нового для неї немає."
            );
        } else {
            kept.push(describePhoto(item, textItem, article, true));
        }
    }
    if (article.image_path && !placed) {
        noteAttention(
            pagePlan.page, "у шаблоні немає місця під фото статті '" + article.slug + "'."
        );
    }
    return kept;
}

// ---------------------------------------------------------------------------
// Місця під статті: додавання, видалення, перерозподіл висоти.
//
// Правила зняті з того, як верстальниця сама змінювала MIF між випусками 7-10
// (docs/architecture.md, "Місця під статті"): зайвою стає найменша стаття;
// сусідка в тому ж ряду розширюється на її місце, а якщо ряд зник -- решта
// рядів ділять його висоту; нова стаття з'являється поруч із найменшою.
// Вмикається для газети полем профілю flexible_article_slots.
// ---------------------------------------------------------------------------

var DEFAULT_ROW_GAP = 16; // pt; якщо на сторінці був лише один ряд статей
var LAYOUT_TOLERANCE = 1; // pt
var MIN_COLUMNS = 2;
var MAX_COLUMNS = 4;
var MOSTLY_FULL = 0.85; // менше заповнення -- просимо глянути на сторінку

function isLocked(item) {
    return item.locked === true || (!!item.itemLayer && item.itemLayer.locked === true);
}

function isHidden(item) {
    return item.visible === false || (!!item.itemLayer && item.itemLayer.visible === false);
}

/**
 * Описує кластер як "місце під статтю": pieces -- текстові фрейми згори вниз
 * (останній -- з тілом, саме він змінює висоту), photos, і спільні межі.
 * Повертає рядок із причиною, якщо будова незрозуміла.
 */
function readSlot(cluster) {
    var pieces = [cluster.headline.item];
    var photos = [];
    var counts = { lead_intro: 0, body: 0 };
    var i;
    for (i = 0; i < cluster.members.length; i++) {
        var member = cluster.members[i];
        if (member.kind === "photo") {
            photos.push(member.item);
        } else if (counts[member.role] === undefined) {
            // Рубрика, вихідні дані тощо: не частина статті. Якщо такий фрейм
            // стоїть серед статей, його помітить readPageLayout().
            continue;
        } else if (counts[member.role] === 0) {
            counts[member.role] = 1;
            pieces.push(member.item);
        } else {
            return "зайвий текстовий фрейм id " + member.item.id;
        }
    }
    pieces.sort(function (a, b) {
        return itemBounds(a)[0] - itemBounds(b)[0];
    });
    if (pieces[0] !== cluster.headline.item) {
        return "текст вище за свій заголовок, фрейм id " + pieces[0].id;
    }

    var bounds = itemBounds(pieces[0]).slice(0);
    for (i = 0; i < pieces.length; i++) {
        var b = itemBounds(pieces[i]);
        if (pieces[i].nextTextFrame || pieces[i].previousTextFrame) {
            return "зв'язані текстові фрейми, id " + pieces[i].id;
        }
        if (i > 0 && b[0] < itemBounds(pieces[i - 1])[2] - LAYOUT_TOLERANCE) {
            return "фрейми однієї статті перекриваються, id " + pieces[i].id;
        }
        bounds = [
            Math.min(bounds[0], b[0]), Math.min(bounds[1], b[1]),
            Math.max(bounds[2], b[2]), Math.max(bounds[3], b[3])
        ];
    }
    var all = pieces.concat(photos);
    for (i = 0; i < all.length; i++) {
        if (isLocked(all[i])) {
            return "заблокований об'єкт id " + all[i].id;
        }
    }
    return { cluster: cluster, pieces: pieces, photos: photos, bounds: bounds, isCopy: false };
}

/**
 * Межі для перевірки перетину. Лінія у InDesign має нульову висоту або ширину
 * (товщина штриха не рахується), тож "площа" її перетину завжди нуль.
 */
function solidBounds(item) {
    var b = itemBounds(item);
    var y = b[2] - b[0] <= LAYOUT_TOLERANCE ? LAYOUT_TOLERANCE : 0;
    var x = b[3] - b[1] <= LAYOUT_TOLERANCE ? LAYOUT_TOLERANCE : 0;
    return [b[0] - y, b[1] - x, b[2] + y, b[3] + x];
}

/**
 * Якщо це розділова лінія на своєму місці -- запам'ятовує її в описі: row.line
 * (під рядом) або row.sideLines[i] (між i-ю статтею ряду й наступною).
 */
function claimDivider(item, rows) {
    var b = itemBounds(item);
    if (isLocked(item)) {
        return false;
    }
    for (var r = 0; r < rows.length; r++) {
        var row = rows[r];
        if (b[2] - b[0] <= LAYOUT_TOLERANCE) {
            if (r + 1 < rows.length && !row.line && b[0] >= row.bottom - LAYOUT_TOLERANCE &&
                b[2] <= rows[r + 1].top + LAYOUT_TOLERANCE) {
                row.line = item;
                return true;
            }
        } else if (b[3] - b[1] <= LAYOUT_TOLERANCE && b[0] >= row.top - 5 && b[2] <= row.bottom + 5) {
            for (var s = 0; s + 1 < row.slots.length; s++) {
                if (!row.sideLines[s] && b[1] >= row.slots[s].bounds[3] - LAYOUT_TOLERANCE &&
                    b[3] <= row.slots[s + 1].bounds[1] + LAYOUT_TOLERANCE) {
                    row.sideLines[s] = item;
                    return true;
                }
            }
        }
    }
    return false;
}

/**
 * Будова сторінки: ряди місць згори вниз, у ряду -- зліва направо. Повертає
 * {rows, bounds, gap}, або рядок із причиною, якщо рухати щось на цій сторінці
 * небезпечно (там є щось, чого скрипт не розуміє).
 */
function readPageLayout(page, clusters) {
    var slots = [];
    var known = {};
    var i;
    for (i = 0; i < clusters.length; i++) {
        var slot = readSlot(clusters[i]);
        if (typeof slot === "string") {
            return slot;
        }
        var own = slot.pieces.concat(slot.photos);
        for (var o = 0; o < own.length; o++) {
            known["i" + own[o].id] = true;
        }
        slots.push(slot);
    }
    if (slots.length === 0) {
        return "жодної статті не розпізнано";
    }
    slots.sort(function (a, b) {
        return a.bounds[0] - b.bounds[0];
    });

    var rows = [];
    var area = slots[0].bounds.slice(0);
    for (i = 0; i < slots.length; i++) {
        var box = slots[i].bounds;
        var row = rows.length > 0 ? rows[rows.length - 1] : null;
        if (row && box[0] < row.bottom - LAYOUT_TOLERANCE) {
            for (var s = 0; s < row.slots.length; s++) {
                var other = row.slots[s].bounds;
                if (xOverlap(box[1], box[3], other[1], other[3]) > LAYOUT_TOLERANCE) {
                    return "статті стоять не рядами";
                }
            }
            row.slots.push(slots[i]);
            row.bottom = Math.max(row.bottom, box[2]);
        } else {
            rows.push({
                slots: [slots[i]], top: box[0], bottom: box[2], line: null, sideLines: []
            });
        }
        area = [
            Math.min(area[0], box[0]), Math.min(area[1], box[1]),
            Math.max(area[2], box[2]), Math.max(area[3], box[3])
        ];
    }

    var gaps = 0;
    for (i = 0; i < rows.length; i++) {
        rows[i].slots.sort(function (a, b) {
            return a.bounds[1] - b.bounds[1];
        });
        if (i > 0) {
            gaps += rows[i].top - rows[i - 1].bottom;
        }
    }

    // Розділові лінії між статтями рухаються разом із ними. Усе інше (плашки,
    // групи, фото без статті) після зсуву опинилось би не там, тому сторінку
    // з таким не перебудовуємо.
    var items = page.pageItems.everyItem().getElements();
    for (i = 0; i < items.length; i++) {
        if (known["i" + items[i].id] || isHidden(items[i])) {
            continue;
        }
        if (boundsOverlap(solidBounds(items[i]), area) && !claimDivider(items[i], rows)) {
            return "серед статей є сторонній об'єкт id " + items[i].id;
        }
    }

    return {
        rows: rows,
        bounds: area,
        removedLines: [],
        gap: rows.length > 1 ? gaps / (rows.length - 1) : DEFAULT_ROW_GAP
    };
}

function slotArea(slot) {
    return (slot.bounds[2] - slot.bounds[0]) * (slot.bounds[3] - slot.bounds[1]);
}

/**
 * Найменше місце на сторінці: {row, index} -- або null.
 */
function smallestSlot(rows) {
    var best = null;
    for (var r = 0; r < rows.length; r++) {
        for (var s = 0; s < rows[r].slots.length; s++) {
            if (best === null || slotArea(rows[r].slots[s]) < slotArea(rows[best.row].slots[best.index])) {
                best = { row: r, index: s };
            }
        }
    }
    return best;
}

/**
 * Підганяє кількість місць під кількість статей -- лише в описі сторінки, у
 * документі ще нічого не змінюється. Повертає список прибраних місць.
 */
function matchSlotCount(layout, articleCount) {
    var rows = layout.rows;
    var count = 0;
    var removed = [];
    for (var r = 0; r < rows.length; r++) {
        count += rows[r].slots.length;
    }
    while (count > articleCount) {
        var spot = smallestSlot(rows);
        var slots = rows[spot.row].slots;
        var gone = slots.splice(spot.index, 1)[0];
        removed.push(gone);
        // Разом зі статтею зникає одна лінія: між нею і сусідкою в ряду або, якщо
        // зник увесь ряд, -- під ним (над ним, якщо він останній).
        var line = null;
        if (slots.length > 0) {
            line = rows[spot.row].sideLines.splice(Math.max(spot.index - 1, 0), 1)[0];
        } else if (spot.row < rows.length - 1) {
            line = rows[spot.row].line;
        } else {
            line = rows[spot.row - 1].line;
            rows[spot.row - 1].line = null;
        }
        if (line) {
            layout.removedLines.push(line);
        }
        if (slots.length === 0) {
            rows.splice(spot.row, 1);
        } else if (spot.index > 0) {
            slots[spot.index - 1].bounds[3] = gone.bounds[3];
        } else {
            slots[0].bounds[1] = gone.bounds[1];
        }
        count--;
    }
    while (count < articleCount) {
        var near = smallestSlot(rows);
        var source = rows[near.row].slots[near.index];
        rows.splice(near.row + 1, 0, {
            slots: [{
                cluster: source.cluster,
                pieces: source.pieces,
                photos: source.photos,
                bounds: [
                    source.bounds[0], layout.bounds[1], source.bounds[2], layout.bounds[3]
                ],
                isCopy: true
            }],
            line: rows[near.row].line,
            sideLines: []
        });
        // Під рядом-зразком з'явиться нова лінія; стара лишається над наступним.
        rows[near.row].line = null;
        rows[near.row].needsLine = true;
        count++;
    }
    return removed;
}

function slotsInOrder(layout) {
    var slots = [];
    for (var r = 0; r < layout.rows.length; r++) {
        slots = slots.concat(layout.rows[r].slots);
    }
    return slots;
}

/**
 * Дублює фрейми місця-зразка. Фото -- лише якщо воно є в новій статті.
 */
function createCopy(slot, withPhoto) {
    var source = slot.cluster;
    function duplicateFrame(frame) {
        var copy = {};
        for (var key in frame) {
            if (frame.hasOwnProperty(key)) {
                copy[key] = frame[key];
            }
        }
        copy.item = frame.item.duplicate();
        return copy;
    }
    var cluster = { headline: duplicateFrame(source.headline), members: [] };
    var photoCopied = false;
    slot.pieces = [cluster.headline.item];
    slot.photos = [];
    for (var i = 0; i < source.members.length; i++) {
        var isPhoto = source.members[i].kind === "photo";
        if (isPhoto && (!withPhoto || photoCopied)) {
            continue;
        }
        var member = duplicateFrame(source.members[i]);
        cluster.members.push(member);
        if (isPhoto) {
            photoCopied = true;
            slot.photos.push(member.item);
        } else {
            slot.pieces.push(member.item);
        }
    }
    slot.pieces.sort(function (a, b) {
        return itemBounds(a)[0] - itemBounds(b)[0];
    });
    slot.cluster = cluster;
}

/**
 * Втілює опис сторінки в документі: копії, видалення, нова ширина, лінії.
 */
function buildSlots(layout, slots, removed, articles, pageNumber) {
    var i, p;
    var sample = null;
    for (i = 0; i < layout.rows.length; i++) {
        sample = sample || layout.rows[i].line;
    }
    for (i = 0; i < layout.rows.length; i++) {
        if (layout.rows[i].needsLine) {
            if (sample) {
                layout.rows[i].line = sample.duplicate();
            } else {
                noteAttention(pageNumber, "додайте розділову лінію між статтями: у шаблоні її не було.");
            }
        }
    }
    for (i = 0; i < layout.removedLines.length; i++) {
        layout.removedLines[i].remove();
    }
    // Спершу копії: зразком може бути й місце, яке ще не заповнено.
    for (i = 0; i < slots.length; i++) {
        if (slots[i].isCopy) {
            createCopy(slots[i], !!articles[i].image_path);
        }
    }
    for (i = 0; i < removed.length; i++) {
        var gone = removed[i].pieces.concat(removed[i].photos);
        for (p = 0; p < gone.length; p++) {
            gone[p].remove();
        }
    }
    for (i = 0; i < slots.length; i++) {
        for (p = 0; p < slots[i].pieces.length; p++) {
            var b = itemBounds(slots[i].pieces[p]);
            slots[i].pieces[p].geometricBounds = [b[0], slots[i].bounds[1], b[2], slots[i].bounds[3]];
        }
    }
}

function bodyPiece(slot) {
    return slot.pieces[slot.pieces.length - 1];
}

/**
 * Сусідні статті навмисно мають різну кількість колонок (docs/requirements.md,
 * розд. 5). Після перебудови сусідами можуть стати статті з однаковою -- тоді
 * змінюємо меншу. Статтю з фото не чіпаємо: фото вирівняне по її колонках.
 */
function varyColumns(slots, pageNumber) {
    function columns(index) {
        return index >= 0 && index < slots.length
            ? bodyPiece(slots[index]).textFramePreferences.textColumnCount : 0;
    }
    for (var i = 1; i < slots.length; i++) {
        var current = columns(i);
        if (current !== columns(i - 1) || current < MIN_COLUMNS) {
            continue;
        }
        var order = slotArea(slots[i]) <= slotArea(slots[i - 1]) ? [i, i - 1] : [i - 1, i];
        var changed = false;
        for (var o = 0; o < order.length && !changed; o++) {
            var target = order[o];
            if (slots[target].photos.length > 0) {
                continue;
            }
            var options = [current - 1, current + 1, current - 2, current + 2];
            for (var c = 0; c < options.length && !changed; c++) {
                if (options[c] >= MIN_COLUMNS && options[c] <= MAX_COLUMNS &&
                    options[c] !== columns(target - 1) && options[c] !== columns(target + 1)) {
                    bodyPiece(slots[target]).textFramePreferences.textColumnCount = options[c];
                    changed = true;
                }
            }
        }
        if (!changed) {
            noteAttention(pageNumber, "сусідні статті мають однакову кількість колонок (" + current + ").");
        }
    }
}

function setHeight(item, height) {
    var b = itemBounds(item);
    item.geometricBounds = [b[0], b[1], b[0] + height, b[3]];
}

function moveSlotTo(slot, top) {
    var shift = top - itemBounds(slot.pieces[0])[0];
    var items = slot.pieces.concat(slot.photos);
    for (var i = 0; i < items.length; i++) {
        items[i].move(undefined, [0, shift]);
    }
}

function textFits(item) {
    try {
        item.parentStory.recompose();
    } catch (e) {
        // overflows і сам змушує InDesign перерахувати рядки.
    }
    return !item.overflows;
}

/**
 * Найменша висота (з точністю до 1 pt), за якої текст поміщається; трохи більше
 * за maxHeight, якщо не поміщається й тоді -- щоб це не сплутали з "саме враз".
 */
function neededHeight(item, maxHeight) {
    var low = 0;
    var high = Math.ceil(maxHeight);
    setHeight(item, high);
    if (!textFits(item)) {
        return maxHeight + 1;
    }
    while (high - low > 1) {
        var middle = Math.floor((low + high) / 2);
        setHeight(item, middle);
        if (textFits(item)) {
            high = middle;
        } else {
            low = middle;
        }
    }
    return high;
}

/**
 * Дає окремому фрейму заголовка чи ліда остаточну висоту: шаблонну, якщо вона
 * підходить, або нову, якщо змінилась кількість рядків. Повертає її.
 */
function settleHeight(item, maxHeight) {
    var height = itemBounds(item)[2] - itemBounds(item)[0];
    var need = neededHeight(item, maxHeight);
    if (need <= height && need > height * 0.6) {
        need = height;
    }
    setHeight(item, need);
    return need;
}

/**
 * Скільки висоти треба статті. Окремі фрейми заголовка й ліда при цьому
 * отримують свою остаточну висоту.
 */
function measureSlot(slot, maxHeight) {
    var used = 0;
    var top = itemBounds(slot.pieces[0])[0];
    for (var i = 0; i < slot.pieces.length - 1; i++) {
        var piece = slot.pieces[i];
        var height = itemBounds(piece)[2] - itemBounds(piece)[0];
        var gap = itemBounds(slot.pieces[i + 1])[0] - itemBounds(piece)[2];
        // Тимчасово високий фрейм заголовка накриває фото своєї ж статті.
        var restoreWrap = suspendWrap(slot.photos);
        var need;
        try {
            need = settleHeight(piece, maxHeight / 2);
        } finally {
            restoreWrap();
        }
        // Решта статті (з фото) -- слідом за новим низом цього фрейму.
        var shift = need - height;
        var rest = slot.pieces.slice(i + 1).concat(slot.photos);
        for (var r = 0; r < rest.length; r++) {
            rest[r].move(undefined, [0, shift]);
        }
        used += need + gap;
    }
    var total = used + neededHeight(bodyPiece(slot), maxHeight - used);
    for (var p = 0; p < slot.photos.length; p++) {
        total = Math.max(total, itemBounds(slot.photos[p])[2] - top);
    }
    return total;
}

/**
 * Вимикає обтікання фото й повертає функцію, що його відновлює.
 */
function suspendWrap(photos) {
    var saved = [];
    for (var i = 0; i < photos.length; i++) {
        var wrap = photos[i].textWrapPreferences;
        saved.push({ wrap: wrap, mode: wrap.textWrapMode, offset: wrap.textWrapOffset });
        wrap.textWrapMode = TextWrapModes.NONE;
    }
    return function () {
        for (var s = 0; s < saved.length; s++) {
            saved[s].wrap.textWrapMode = saved[s].mode;
            try {
                saved[s].wrap.textWrapOffset = saved[s].offset;
            } catch (e) {
                // Для цього режиму відступів немає.
            }
        }
    };
}

/**
 * Ділить висоту сторінки між рядами статей пропорційно тому, скільки місця
 * справді займає їхній текст разом із фото. Викликається після вставки тексту.
 * Якщо всім разом затісно, спершу narrowText() звужує текст усіх статей до
 * дозволеної межі, і ділимо ще раз: одні статті мають запас, інші вже ні.
 * Якщо затісно й тоді -- makeRoom(fits) звільняє місце за рахунок фото.
 */
function shareHeight(layout, pageNumber, narrowText, makeRoom) {
    var rows = layout.rows;
    var top = layout.bounds[0];
    var pageHeight = layout.bounds[2] - top;
    var available = pageHeight - layout.gap * (rows.length - 1);
    var slots = slotsInOrder(layout);
    var total = measureRows(layout, slots, top, pageHeight);
    if (total > available) {
        narrowText();
        total = measureRows(layout, slots, top, pageHeight);
    }
    if (total > available) {
        makeRoom(function () {
            total = measureRows(layout, slots, top, pageHeight);
            return total <= available;
        });
    }

    var cursor = top;
    for (var r = 0; r < rows.length; r++) {
        var bottom = cursor + rows[r].need * available / total;
        for (var s = 0; s < rows[r].slots.length; s++) {
            var slot = rows[r].slots[s];
            moveSlotTo(slot, cursor);
            setHeight(bodyPiece(slot), bottom - itemBounds(bodyPiece(slot))[0]);
        }
        placeDividers(rows[r], cursor, bottom, layout.gap);
        cursor = bottom + layout.gap;
    }
    if (total < available * MOSTLY_FULL) {
        noteAttention(
            pageNumber, "тексту замало: він займає близько " + Math.round(100 * total / available) +
            "% сторінки, рядки можуть бути розтягнуті."
        );
    }
}

/**
 * Ставить лінії ряду на нові місця: під рядом -- посередині проміжку, між
 * сусідніми статтями -- на всю нову висоту ряду.
 */
function placeDividers(row, top, bottom, gap) {
    if (row.line) {
        row.line.move(undefined, [0, bottom + gap / 2 - itemBounds(row.line)[0]]);
    }
    for (var i = 0; i < row.sideLines.length; i++) {
        if (row.sideLines[i]) {
            var b = itemBounds(row.sideLines[i]);
            row.sideLines[i].geometricBounds = [top, b[1], bottom, b[3]];
        }
    }
}

/**
 * Записує в кожен ряд потрібну йому висоту (need) і повертає їхню суму.
 */
function measureRows(layout, slots, top, pageHeight) {
    var rows = layout.rows;
    var r, s;

    // Міряємо кожну статтю вгорі області, де для неї точно є місце. Чужі фото
    // тим часом не повинні відштовхувати її текст.
    for (s = 0; s < slots.length; s++) {
        var foreign = [];
        for (r = 0; r < slots.length; r++) {
            if (r !== s) {
                foreign = foreign.concat(slots[r].photos);
            }
        }
        var restoreWrap = suspendWrap(foreign);
        try {
            moveSlotTo(slots[s], top);
            slots[s].need = measureSlot(slots[s], pageHeight);
        } finally {
            restoreWrap();
        }
    }

    var total = 0;
    for (r = 0; r < rows.length; r++) {
        rows[r].need = 0;
        for (s = 0; s < rows[r].slots.length; s++) {
            rows[r].need = Math.max(rows[r].need, rows[r].slots[s].need);
        }
        total += rows[r].need;
    }
    return total;
}

/**
 * Розкладає статті на сторінку. Якщо місць більше чи менше, ніж статей, і
 * будова сторінки зрозуміла -- прибирає або додає місця. Інакше сторінка
 * лишається без ЖОДНИХ змін: усе перевіряємо до першої заміни.
 */
function applyArticlesToPage(page, pagePlan, ctx) {
    function skip(reason) {
        log("[Рівень 2] Сторінка " + pagePlan.page + ": " + reason + " -- пропущено без змін.");
        SKIPPED_PAGES.push(pagePlan.page + " (" + reason + ")");
    }

    // Буквально всі фрейми з роллю й стилем -- щоб було видно, чому якийсь із
    // них не розпізнано як статтю.
    function logFrames(clusters) {
        for (var c = 0; c < clusters.length; c++) {
            log(
                "[Рівень 2] Сторінка " + pagePlan.page + ": місце під статтю #" + (c + 1) + " -- " +
                describeClusterForLog(clusters[c])
            );
        }
        var allFrames = collectPageFrames(page, ctx);
        for (var a = 0; a < allFrames.length; a++) {
            log(
                "[Рівень 2] Сторінка " + pagePlan.page + ": фрейм #" + (a + 1) + " -- " +
                describeFrameForLog(allFrames[a])
            );
        }
    }

    if (!ctx.styleRoles && !ctx.sizeRoles) {
        skip("для газети '" + ctx.plan.newspaper_id + "' не визначено ролей стилів");
        return;
    }

    var grouping = findArticleClusters(page, ctx);
    var clusters = grouping.clusters;
    var articleCount = pagePlan.articles.length;
    var i;

    if (ctx.styleRoles && grouping.unclaimed.length > 0) {
        logFrames(clusters);
        skip("є текст без заголовка, незрозуміло до якої статті він належить");
        return;
    }

    // layout -- опис рядів, або null: тоді фрейми лишаються, де були.
    var layout = null;
    var problem = "для цієї газети місця під статті ще не додаються й не прибираються";
    if (ctx.plan.flexible_article_slots === true && ctx.styleRoles) {
        var reading = readPageLayout(page, clusters);
        if (typeof reading === "string") {
            problem = reading;
        } else {
            layout = reading;
        }
    }
    if (!layout && clusters.length !== articleCount) {
        logFrames(clusters);
        skip(
            "місць під статті в шаблоні: " + clusters.length + ", статей у номері: " +
            articleCount + "; " + problem
        );
        return;
    }

    // Явний складений ключ: сортування рушія ExtendScript не гарантовано
    // стабільне, а статті з одного файлу мають однаковий order.
    var articles = pagePlan.articles.slice().sort(function (a, b) {
        if (a.order !== b.order) {
            return a.order - b.order;
        }
        return (a.sub_order || 0) - (b.sub_order || 0);
    });

    var removed = [];
    var slots = [];
    if (layout) {
        removed = matchSlotCount(layout, articleCount);
        slots = slotsInOrder(layout);
        clusters = [];
        for (i = 0; i < slots.length; i++) {
            clusters.push(slots[i].cluster);
        }
    }

    for (i = 0; i < articles.length; i++) {
        if (!articles[i].title || !articles[i].body) {
            skip("стаття '" + articles[i].slug + "' без заголовка або тексту");
            return;
        }
        if (!planArticleFill(clusters[i], articles[i], ctx)) {
            skip("у шаблоні немає фрейму для тексту статті '" + articles[i].slug + "'");
            return;
        }
    }

    // --- Від цього місця сторінка змінюється. ---
    if (layout) {
        buildSlots(layout, slots, removed, articles, pagePlan.page);
        for (i = 0; i < slots.length; i++) {
            clusters[i] = slots[i].cluster;
        }
        if (removed.length > 0) {
            noteAttention(
                pagePlan.page, "прибрано місць під статті: " + removed.length + " (статей у номері: " +
                articleCount + ")."
            );
        }
    }

    var fillsByArticle = [];
    for (i = 0; i < articles.length; i++) {
        var fills = planArticleFill(clusters[i], articles[i], ctx);
        for (var f = 0; f < fills.length; f++) {
            insertParts(fills[f].frame.item, fills[f].parts, ctx);
        }
        fillsByArticle.push(fills);
        applyHeadlineFontAlternation(
            clusters[i].headline.item, ctx.plan, i, pagePlan.page, articles[i].slug
        );
    }

    var photosByArticle = [];
    var allPhotos = [];
    for (i = 0; i < articles.length; i++) {
        photosByArticle.push(
            updatePhotos(clusters[i], layout ? slots[i] : null, articles[i], pagePlan)
        );
        allPhotos = allPhotos.concat(photosByArticle[i]);
    }

    if (layout) {
        for (i = 0; i < slots.length; i++) {
            if (slots[i].isCopy) {
                noteAttention(pagePlan.page, "додано місце під статтю '" + articles[i].slug + "'.");
            }
        }
        if (removed.length > 0 || articleCount > grouping.clusters.length) {
            varyColumns(slots, pagePlan.page);
        }
        shareHeight(layout, pagePlan.page, function () {
            for (var a = 0; a < fillsByArticle.length; a++) {
                for (var b = 0; b < fillsByArticle[a].length; b++) {
                    var narrow = fillsByArticle[a][b];
                    narrowText(narrow.frame.item, narrow.parts, ctx.minScale);
                }
            }
        }, function (fits) {
            makeRoomWithPhotos(allPhotos, fits, function (photo) {
                for (var a = 0; a < slots.length; a++) {
                    if (articles[a] === photo.article) {
                        forgetPhoto(photo.item, slots[a], clusters[a]);
                    }
                }
            }, pagePlan.page);
        });
    }

    function articleFits(index) {
        var fits = true;
        for (var p = 0; p < fillsByArticle[index].length; p++) {
            fits = fitFrameText(
                fillsByArticle[index][p].frame.item, fillsByArticle[index][p].parts, ctx
            ) && fits;
        }
        return fits;
    }

    // Коли межі статей не рухаються, допомогти може лише власне фото статті --
    // і лише те, що справді стоїть на її тексті.
    function freeOwnPhotos(index) {
        var own = [];
        for (var p = 0; p < photosByArticle[index].length; p++) {
            for (var q = 0; q < fillsByArticle[index].length; q++) {
                if (boundsOverlap(
                    itemBounds(photosByArticle[index][p].item),
                    itemBounds(fillsByArticle[index][q].frame.item)
                )) {
                    own.push(photosByArticle[index][p]);
                    break;
                }
            }
        }
        return makeRoomWithPhotos(own, function () {
            return articleFits(index);
        }, function (photo) {
            forgetPhoto(photo.item, null, clusters[index]);
        }, pagePlan.page);
    }

    for (i = 0; i < articles.length; i++) {
        var article = articles[i];
        var fits = articleFits(i);
        if (!fits && !layout) {
            fits = freeOwnPhotos(i);
        }
        log(
            "[Рівень 2] Сторінка " + pagePlan.page + ", стаття '" + article.slug +
            "': вставлено повністю (фрейм id " + clusters[i].headline.item.id + ")."
        );
        if (!fits) {
            noteAttention(pagePlan.page, "стаття '" + article.slug + "' не поміщається у фрейм.");
        }
        reportOldPhotos(clusters[i], article, pagePlan);
    }
}

function main() {
    var docFile = pickFile("Виберіть файл-основу (.indd) попереднього випуску:", "docPath");
    var planFile = pickFile("Виберіть layout_plan.json:", "planPath");
    var plan = loadLayoutPlan(planFile);

    var fontWarnings = checkFonts(plan);
    if (fontWarnings.length > 0) {
        var proceed = confirm(
            "Попередження про шрифти:\n\n" + fontWarnings.join("\n") +
            "\n\nInDesign автоматично підмінить відсутні шрифти на схожі -- " +
            "текст переверстається, але видима гарнітура буде іншою (наприклад, " +
            "замість очікуваного шрифту з'явиться щось на кшталт \"Everest-Demi\").\n\n" +
            "Щоб виправити: покладіть файли цих шрифтів у папку \"Document Fonts\" " +
            "поруч із .indd-файлом цього випуску (InDesign підхопить їх автоматично, " +
            "без встановлення в систему), і запустіть скрипт знову.\n\n" +
            "Продовжити верстку попри це (OK) чи скасувати (Cancel)?",
            true
        );
        if (!proceed) {
            throw new Error("Скасовано користувачем через відсутні шрифти.");
        }
    }

    var meta = promptForIssueMeta();
    var doc = app.open(docFile);
    updateIssueLines(doc, meta);

    // Документи газет міряються в міліметрах; тут усі відстані -- у пунктах.
    var previousUnit = app.scriptPreferences.measurementUnit;
    app.scriptPreferences.measurementUnit = MeasurementUnits.POINTS;
    try {
        var ctx = buildContext(doc, plan);
        ctx.subheadlineSample = findSubheadlineSample(ctx);

        for (var i = 0; i < plan.pages.length; i++) {
            var pagePlan = plan.pages[i];
            if (pagePlan.status !== "planned" && pagePlan.status !== "planned_page1_special") {
                continue; // ручні/спеціальні/поза межами/порожні сторінки не чіпаємо
            }
            var page = doc.pages.item(pagePlan.page - 1);
            if (pagePlan.status === "planned_page1_special") {
                applyMifPage1Special(page, pagePlan, ctx);
            } else {
                applyArticlesToPage(page, pagePlan, ctx);
            }
        }
    } finally {
        app.scriptPreferences.measurementUnit = previousUnit;
    }

    if (SKIPPED_PAGES.length > 0) {
        log(
            "!!! УВАГА: " + SKIPPED_PAGES.length + " сторінк(а/и) ПРОПУЩЕНО без жодних змін " +
            "(старі статті лишились як є) -- " + SKIPPED_PAGES.join("; ") + "."
        );
    } else {
        log("Усі заплановані сторінки оброблено без пропусків.");
    }
    if (ATTENTION.length > 0) {
        log("!!! Перевірте вручну:\n  - " + ATTENTION.join("\n  - "));
    }

    return RUN_LOG.join("\n");
}

main();
