from __future__ import annotations

import asyncio
import io
import logging
import re
import time
from pathlib import Path
from typing import Iterable

from aiogram import Bot

try:
    from PIL import Image, ImageDraw, ImageFont
except ImportError:  # pragma: no cover - runtime dependency in requirements.txt
    Image = None  # type: ignore[assignment]
    ImageDraw = None  # type: ignore[assignment]
    ImageFont = None  # type: ignore[assignment]

logger = logging.getLogger("elitemoderationbot.rank_cards")

# Design tokens matching Graphite & Ivory Member Rank Card UI
BG_CANVAS = (22, 22, 25)
BG_CANVAS_TOP = (27, 27, 30)
BG_CANVAS_BOTTOM = (18, 18, 20)
HEADER_LIGHT = (247, 244, 237)
HEADER_MUTED = (142, 142, 149)
CARD_WHITE = (247, 244, 237)
CARD_BORDER = (232, 226, 214)
CARD_SHADOW = (8, 8, 10)
CRIMSON_TOP = (182, 22, 32)
CRIMSON_BOTTOM = (126, 9, 17)
SOFT_PINK_BG = (245, 228, 225)
SOFT_PINK_TEXT = (158, 20, 27)
SLATE_PILL_BG = (234, 229, 218)
SLATE_PILL_TEXT = (74, 71, 64)
TEXT_DARK = (17, 17, 20)
TEXT_MUTED = (126, 123, 116)
TEXT_WHITE = (255, 255, 255)
TEXT_WHITE_SOFT = (248, 218, 220)

_AVATAR_CACHE: dict[int, tuple[float, bytes | None]] = {}
_AVATAR_TTL_SEC = 300.0
BOT_LOGO_PATH = Path(__file__).resolve().parent.parent / "assets" / "giftbot_logo.png"
_BOT_LOGO_CACHE: dict[int, Image.Image] = {}

_BOLD_FONT_CANDIDATES = (
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    "/usr/share/fonts/truetype/noto/NotoSans-Bold.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
)
_REG_FONT_CANDIDATES = (
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
)


def _find_font_path(candidates: tuple[str, ...]) -> str | None:
    for path in candidates:
        if Path(path).is_file():
            return path
    return None


_BOLD_FONT_PATH = _find_font_path(_BOLD_FONT_CANDIDATES)
_REG_FONT_PATH = _find_font_path(_REG_FONT_CANDIDATES)


def _font(size: int, *, bold: bool = False):
    assert ImageFont is not None
    path = _BOLD_FONT_PATH if bold else (_REG_FONT_PATH or _BOLD_FONT_PATH)
    if path:
        try:
            return ImageFont.truetype(path, size=size)
        except OSError:
            pass
    try:
        return ImageFont.load_default(size=size)
    except TypeError:  # Older Pillow fallback
        return ImageFont.load_default()


def _clean_text(raw: str | None, fallback: str = "") -> str:
    txt = (raw or "").strip()
    # Replace high astral emojis that DejaVuSans renders as blank boxes
    cleaned = re.sub(r"[\U00010000-\U0010FFFF\u2600-\u27BF\uFE0F]", "", txt).strip()
    return cleaned or fallback


def _fit_text(draw, text: str, font, max_width: int) -> str:
    if not text:
        return ""
    bbox = draw.textbbox((0, 0), text, font=font)
    if bbox[2] - bbox[0] <= max_width:
        return text
    cur = text
    while len(cur) > 1:
        cur = cur[:-1]
        candidate = cur.rstrip() + "..."
        cb = draw.textbbox((0, 0), candidate, font=font)
        if cb[2] - cb[0] <= max_width:
            return candidate
    return "..."


def _text_size(draw, text: str, font) -> tuple[int, int]:
    bbox = draw.textbbox((0, 0), text, font=font)
    return int(bbox[2] - bbox[0]), int(bbox[3] - bbox[1])


def _draw_centered_text(draw, cx: float, cy: float, text: str, font, fill) -> None:
    draw.text((cx, cy), text, font=font, fill=fill, anchor="mm")


def _make_crimson_gradient(size: tuple[int, int], radius: int) -> Image.Image:
    w, h = size
    scale = 2
    sw, sh = w * scale, h * scale
    grad = Image.new("RGBA", (sw, sh))
    px = grad.load()
    assert px is not None
    r1, g1, b1 = CRIMSON_TOP
    r2, g2, b2 = CRIMSON_BOTTOM
    denom = max(1, (sw - 1) + (sh - 1))
    # Build per-row / diagonal gradient cleanly
    for y in range(sh):
        for x in range(sw):
            t = (x + y) / denom
            px[x, y] = (
                int(r1 + (r2 - r1) * t),
                int(g1 + (g2 - g1) * t),
                int(b1 + (b2 - b1) * t),
                255,
            )
    mask = Image.new("L", (sw, sh), 0)
    md = ImageDraw.Draw(mask)
    md.rounded_rectangle((0, 0, sw - 1, sh - 1), radius=radius * scale, fill=255)
    grad.putalpha(mask)
    return grad.resize((w, h), Image.Resampling.LANCZOS)


def _draw_rounded_card(
    canvas: Image.Image,
    box: tuple[int, int, int, int],
    *,
    radius: int = 28,
    fill: tuple[int, int, int] = CARD_WHITE,
    border: tuple[int, int, int] = CARD_BORDER,
) -> None:
    x1, y1, x2, y2 = box
    w = x2 - x1
    h = y2 - y1
    scale = 2
    layer = Image.new("RGBA", (w * scale, (h + 6) * scale), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.rounded_rectangle(
        (0, 3 * scale, w * scale - 1, (h + 3) * scale - 1),
        radius=radius * scale,
        fill=(*CARD_SHADOW, 180),
    )
    d.rounded_rectangle(
        (0, 0, w * scale - 1, h * scale - 1),
        radius=radius * scale,
        fill=(*fill, 255),
        outline=(*border, 255),
        width=scale,
    )
    out = layer.resize((w, h + 6), Image.Resampling.LANCZOS)
    canvas.paste(out, (x1, y1), out)


def _new_graphite_canvas(w: int, h: int) -> Image.Image:
    """Creates a subtle vertical charcoal graphite backdrop (#1B1B1E -> #121214)."""
    img = Image.new("RGBA", (w, h), (*BG_CANVAS, 255))
    d = ImageDraw.Draw(img)
    r1, g1, b1 = BG_CANVAS_TOP
    r2, g2, b2 = BG_CANVAS_BOTTOM
    denom = max(1, h - 1)
    for y in range(h):
        t = y / denom
        col = (
            int(r1 + (r2 - r1) * t),
            int(g1 + (g2 - g1) * t),
            int(b1 + (b2 - b1) * t),
            255,
        )
        d.line((0, y, w - 1, y), fill=col)
    return img


def _draw_group_pill(canvas: Image.Image, group_tag: str, right_x: int, top_y: int) -> None:
    draw = ImageDraw.Draw(canvas)
    pill_font = _font(21, bold=True)
    safe_tag = _fit_text(draw, _clean_text(group_tag, "Group"), pill_font, 420)
    tw, th = _text_size(draw, safe_tag, pill_font)
    pw = max(120, tw + 48)
    ph = 44
    pill = _make_crimson_gradient((pw, ph), radius=22)
    px = right_x - pw
    canvas.paste(pill, (px, top_y), pill)
    pd = ImageDraw.Draw(canvas)
    _draw_centered_text(pd, px + pw / 2, top_y + ph / 2, safe_tag, pill_font, TEXT_WHITE)


def _build_bot_logo_icon(size: int = 54) -> Image.Image:
    """Loads the bundled bot logo (cropped to its ivory squircle) with procedural Graphite & Ivory fallback."""
    cached = _BOT_LOGO_CACHE.get(size)
    if cached is not None:
        return cached.copy()

    scale = 2
    ss = size * scale
    radius = max(12, int(ss * 0.24))
    out = Image.new("RGBA", (ss, ss), (0, 0, 0, 0))
    loaded = False

    if BOT_LOGO_PATH.is_file():
        try:
            src = Image.open(BOT_LOGO_PATH).convert("RGBA")
            w0, h0 = src.size
            # Crop tightly around the centered ivory squircle (15.8%..84.2%)
            x1 = int(w0 * 0.1582)
            y1 = int(h0 * 0.1582)
            x2 = int(w0 * 0.8418)
            y2 = int(h0 * 0.8418)
            if x2 > x1 and y2 > y1:
                src = src.crop((x1, y1, x2, y2))
            src = src.resize((ss, ss), Image.Resampling.LANCZOS)
            mask = Image.new("L", (ss, ss), 0)
            ImageDraw.Draw(mask).rounded_rectangle((0, 0, ss - 1, ss - 1), radius=radius, fill=255)
            src.putalpha(mask)
            out = src
            loaded = True
        except Exception:
            loaded = False

    if not loaded:
        d = ImageDraw.Draw(out)
        d.rounded_rectangle(
            (0, 0, ss - 1, ss - 1),
            radius=radius,
            fill=(*CARD_WHITE, 255),
            outline=(*CARD_BORDER, 255),
            width=scale,
        )
        # Charcoal cat/mask silhouette matching the brand emblem
        pad = int(ss * 0.20)
        d.rounded_rectangle(
            (pad, int(ss * 0.26), ss - pad, int(ss * 0.78)),
            radius=int(ss * 0.10),
            fill=(*BG_CANVAS, 255),
        )
        # Left & right ears
        d.polygon(
            [(pad, int(ss * 0.36)), (pad, int(ss * 0.20)), (int(ss * 0.38), int(ss * 0.30))],
            fill=(*BG_CANVAS, 255),
        )
        d.polygon(
            [(ss - pad, int(ss * 0.36)), (ss - pad, int(ss * 0.20)), (int(ss * 0.62), int(ss * 0.30))],
            fill=(*BG_CANVAS, 255),
        )
        # White curved happy eyes
        for ex in (int(ss * 0.35), int(ss * 0.65)):
            d.pieslice(
                (ex - int(ss * 0.08), int(ss * 0.56), ex + int(ss * 0.08), int(ss * 0.68)),
                start=180,
                end=360,
                fill=(255, 255, 255, 255),
            )
        # Crimson bow with ivory outline
        cx, cy = ss // 2, int(ss * 0.36)
        bw, bh = int(ss * 0.18), int(ss * 0.10)
        d.polygon(
            [(cx, cy), (cx - bw, cy - bh), (cx - bw, cy + bh)],
            fill=(*CRIMSON_TOP, 255),
            outline=(*CARD_WHITE, 255),
        )
        d.polygon(
            [(cx, cy), (cx + bw, cy - bh), (cx + bw, cy + bh)],
            fill=(*CRIMSON_TOP, 255),
            outline=(*CARD_WHITE, 255),
        )
        kr = int(ss * 0.055)
        d.rounded_rectangle(
            (cx - kr, cy - kr, cx + kr, cy + kr),
            radius=max(3, kr // 2),
            fill=(*CRIMSON_BOTTOM, 255),
            outline=(*CARD_WHITE, 255),
            width=scale,
        )

    final_img = out.resize((size, size), Image.Resampling.LANCZOS)
    _BOT_LOGO_CACHE[size] = final_img
    return final_img.copy()


def _draw_header(
    canvas: Image.Image,
    title_bold: str,
    title_muted: str,
    group_username: str | None,
    group_title: str,
    *,
    show_logo: bool = True,
    show_title: bool = True,
    margin_x: int = 52,
    top_y: int = 36,
    logo_size: int | None = None,
) -> None:
    x = margin_x
    if show_logo:
        resolved_logo_size = logo_size if logo_size is not None else (44 if show_title else 48)
        logo_y = top_y if show_title else max(12, top_y - 2)
        logo_img = _build_bot_logo_icon(resolved_logo_size)
        canvas.paste(logo_img, (x, logo_y), logo_img)
        x += resolved_logo_size + 14

    if show_title and (title_bold or title_muted):
        draw = ImageDraw.Draw(canvas)
        hdr_font_b = _font(29, bold=True)
        hdr_font_r = _font(29, bold=False)
        y = top_y + 6
        if title_bold:
            draw.text((x, y), title_bold, font=hdr_font_b, fill=HEADER_LIGHT)
            bw, _ = _text_size(draw, title_bold, hdr_font_b)
            x += bw + 10
        if title_muted:
            draw.text((x, y), title_muted, font=hdr_font_r, fill=HEADER_MUTED)

    pill_label = (
        f"@{group_username.strip().lstrip('@')}"
        if group_username and group_username.strip()
        else _clean_text(group_title, "Group")
    )
    _draw_group_pill(canvas, pill_label, right_x=canvas.width - margin_x, top_y=top_y)


def _make_circular_avatar(
    avatar_bytes: bytes | None,
    display_name: str,
    diameter: int,
) -> Image.Image:
    scale = 2
    sd = diameter * scale
    if avatar_bytes:
        try:
            src = Image.open(io.BytesIO(avatar_bytes)).convert("RGBA")
            side = min(src.size)
            left = (src.width - side) // 2
            top = (src.height - side) // 2
            src = src.crop((left, top, left + side, top + side)).resize(
                (sd, sd), Image.Resampling.LANCZOS
            )
            mask = Image.new("L", (sd, sd), 0)
            ImageDraw.Draw(mask).ellipse((0, 0, sd - 1, sd - 1), fill=255)
            src.putalpha(mask)
            return src.resize((diameter, diameter), Image.Resampling.LANCZOS)
        except Exception:
            pass

    circle = _make_crimson_gradient((diameter, diameter), radius=diameter // 2)
    initials = "".join(
        ch.upper() for ch in _clean_text(display_name, "U").split()[:2] if ch
    ) or "U"
    initials = initials[:2]
    d = ImageDraw.Draw(circle)
    f = _font(max(16, int(diameter * 0.4)), bold=True)
    _draw_centered_text(d, diameter / 2, diameter / 2, initials, f, TEXT_WHITE)
    return circle


def _draw_chat_bubble_icon(size: int = 74) -> Image.Image:
    badge = _make_crimson_gradient((size, size), radius=18)
    s = 2
    over = Image.new("RGBA", (size * s, size * s), (0, 0, 0, 0))
    d = ImageDraw.Draw(over)
    cx, cy = (size * s) // 2, (size * s) // 2
    bw, bh = int(size * 0.48 * s), int(size * 0.36 * s)
    x1, y1 = cx - bw // 2, cy - bh // 2 - int(3 * s)
    x2, y2 = cx + bw // 2, cy + bh // 2 - int(3 * s)
    d.rounded_rectangle((x1, y1, x2, y2), radius=10 * s, fill=(255, 255, 255, 255))
    tail = [
        (x1 + int(8 * s), y2 - int(2 * s)),
        (x1 + int(4 * s), y2 + int(10 * s)),
        (x1 + int(20 * s), y2 - int(2 * s)),
    ]
    d.polygon(tail, fill=(255, 255, 255, 255))
    icon = over.resize((size, size), Image.Resampling.LANCZOS)
    badge.paste(icon, (0, 0), icon)
    return badge


def _draw_glyph_badge(glyph: str, size: int = 74) -> Image.Image:
    badge = _make_crimson_gradient((size, size), radius=18)
    d = ImageDraw.Draw(badge)
    f = _font(int(size * 0.5), bold=True)
    _draw_centered_text(d, size / 2, size / 2, glyph, f, TEXT_WHITE)
    return badge


def _draw_trophy_badge(size: int = 74) -> Image.Image:
    badge = _make_crimson_gradient((size, size), radius=18)
    s = 2
    over = Image.new("RGBA", (size * s, size * s), (0, 0, 0, 0))
    d = ImageDraw.Draw(over)
    cx, cy = (size * s) // 2, (size * s) // 2
    # Cup bowl
    d.rounded_rectangle(
        (cx - 15 * s, cy - 18 * s, cx + 15 * s, cy + 4 * s),
        radius=8 * s,
        fill=(255, 255, 255, 255),
    )
    # Handles
    d.arc(
        (cx - 23 * s, cy - 14 * s, cx - 10 * s, cy - 1 * s),
        start=90,
        end=270,
        fill=(255, 255, 255, 255),
        width=3 * s,
    )
    d.arc(
        (cx + 10 * s, cy - 14 * s, cx + 23 * s, cy - 1 * s),
        start=270,
        end=90,
        fill=(255, 255, 255, 255),
        width=3 * s,
    )
    # Stem & base
    d.rectangle((cx - 3 * s, cy + 3 * s, cx + 3 * s, cy + 13 * s), fill=(255, 255, 255, 255))
    d.rounded_rectangle(
        (cx - 12 * s, cy + 12 * s, cx + 12 * s, cy + 18 * s),
        radius=3 * s,
        fill=(255, 255, 255, 255),
    )
    icon = over.resize((size, size), Image.Resampling.LANCZOS)
    badge.paste(icon, (0, 0), icon)
    return badge


async def fetch_user_avatar_bytes(bot: Bot | None, user_id: int) -> bytes | None:
    if bot is None or user_id <= 0:
        return None
    now = time.monotonic()
    cached = _AVATAR_CACHE.get(user_id)
    if cached and now - cached[0] < _AVATAR_TTL_SEC:
        return cached[1]

    data: bytes | None = None
    try:
        photos = await asyncio.wait_for(
            bot.get_user_profile_photos(user_id=user_id, limit=1), timeout=2.0
        )
        photo_rows = getattr(photos, "photos", None) or []
        if photo_rows and photo_rows[0]:
            # Pick ~160px thumbnail or middle size for crisp speed
            sizes = photo_rows[0]
            chosen = sizes[min(1, len(sizes) - 1)]
            file_info = await asyncio.wait_for(
                bot.get_file(chosen.file_id), timeout=2.0
            )
            file_path = getattr(file_info, "file_path", None)
            if file_path:
                buf = io.BytesIO()
                await asyncio.wait_for(
                    bot.download_file(file_path, destination=buf), timeout=2.5
                )
                raw = buf.getvalue()
                if raw:
                    data = raw
    except Exception:
        data = None

    _AVATAR_CACHE[user_id] = (now, data)
    return data


async def fetch_avatars_map(
    bot: Bot | None, user_ids: Iterable[int]
) -> dict[int, bytes | None]:
    unique_ids = list(dict.fromkeys(int(uid) for uid in user_ids if int(uid) > 0))
    if not unique_ids or bot is None:
        return {}
    results = await asyncio.gather(
        *(fetch_user_avatar_bytes(bot, uid) for uid in unique_ids),
        return_exceptions=True,
    )
    out: dict[int, bytes | None] = {}
    for uid, res in zip(unique_ids, results):
        out[uid] = res if isinstance(res, bytes) else None
    return out


def render_member_rank_card_png(
    *,
    group_title: str,
    group_username: str | None,
    user_id: int,
    first_name: str,
    username: str | None,
    rank: int | None,
    messages_sent: int,
    total_members: int,
    avatar_bytes: bytes | None = None,
) -> bytes:
    """Renders the minimalist Member Rank Card PNG in the Graphite & Ivory UI with the bot logo icon."""
    if Image is None:
        raise RuntimeError("Pillow is required to render rank cards")

    w, h = 1280, 568
    canvas = _new_graphite_canvas(w, h)
    _draw_header(
        canvas,
        "",
        "",
        group_username,
        group_title,
        show_logo=True,
        show_title=False,
        margin_x=49,
        top_y=41,
        logo_size=48,
    )

    # Main Profile Hero Card (exact 1280x568 proportions matching reference UI)
    _draw_rounded_card(canvas, (49, 113, 1231, 355), radius=30)
    display_name = _clean_text(first_name, f"User {user_id}")
    avatar = _make_circular_avatar(avatar_bytes, display_name, 172)
    canvas.paste(avatar, (87, 148), avatar)

    draw = ImageDraw.Draw(canvas)
    name_font = _font(54, bold=True)
    handle_font = _font(29, bold=False)
    safe_name = _fit_text(draw, display_name, name_font, 660)
    handle_text = (
        f"@{username.strip().lstrip('@')}"
        if username and username.strip()
        else f"User ID {user_id}"
    )
    safe_handle = _fit_text(draw, handle_text, handle_font, 660)
    draw.text((296, 176), safe_name, font=name_font, fill=TEXT_DARK)
    draw.text((296, 248), safe_handle, font=handle_font, fill=TEXT_MUTED)

    # Right Crimson Rank Square
    rank_box = _make_crimson_gradient((180, 180), radius=32)
    rb_draw = ImageDraw.Draw(rank_box)
    rank_label_font = _font(22, bold=True)
    rank_val_font = _font(66 if (rank is None or rank < 100) else 52, bold=True)
    rank_str = f"#{rank}" if rank is not None else "#—"
    _draw_centered_text(rb_draw, 90, 50, "Rank", rank_label_font, TEXT_WHITE_SOFT)
    _draw_centered_text(rb_draw, 90, 114, rank_str, rank_val_font, TEXT_WHITE)
    canvas.paste(rank_box, (1012, 144), rank_box)

    # Bottom 2-Column Stat Cards
    _draw_rounded_card(canvas, (49, 376, 629, 531), radius=28)
    _draw_rounded_card(canvas, (651, 376, 1231, 531), radius=28)

    msg_badge = _draw_chat_bubble_icon(78)
    canvas.paste(msg_badge, (83, 414), msg_badge)
    standing_badge = _draw_glyph_badge("#", 78)
    canvas.paste(standing_badge, (685, 414), standing_badge)

    draw = ImageDraw.Draw(canvas)
    stat_lbl_font = _font(22, bold=False)
    stat_num_font = _font(42, bold=True)
    stat_sub_font = _font(25, bold=False)

    # Left: Messages Sent
    draw.text((186, 412), "Messages Sent", font=stat_lbl_font, fill=TEXT_MUTED)
    msgs_str = f"{max(0, int(messages_sent)):,}"
    draw.text((186, 447), msgs_str, font=stat_num_font, fill=TEXT_DARK)
    mw, _ = _text_size(draw, msgs_str, stat_num_font)
    msg_unit = "message" if messages_sent == 1 else "messages"
    draw.text((186 + mw + 10, 461), msg_unit, font=stat_sub_font, fill=TEXT_MUTED)

    # Right: Standing
    draw.text((788, 412), "Standing", font=stat_lbl_font, fill=TEXT_MUTED)
    standing_main = f"#{rank}" if rank is not None else "Unranked"
    draw.text((788, 447), standing_main, font=stat_num_font, fill=TEXT_DARK)
    sw, _ = _text_size(draw, standing_main, stat_num_font)
    total_str = f"of {max(1, int(total_members)):,}" if total_members > 0 else "of 0"
    draw.text((788 + sw + 10, 461), total_str, font=stat_sub_font, fill=TEXT_MUTED)

    out = io.BytesIO()
    canvas.convert("RGB").save(out, format="PNG", optimize=True)
    return out.getvalue()


def render_no_active_daily_race_png(
    *,
    group_title: str,
    group_username: str | None,
) -> bytes:
    """Renders clean card PNG when no 24h daily race is currently running."""
    if Image is None:
        raise RuntimeError("Pillow is required to render daily race cards")

    w, h = 1200, 520
    canvas = _new_graphite_canvas(w, h)
    _draw_header(canvas, "Daily Race", "Status", group_username, group_title)
    _draw_rounded_card(canvas, (52, 108, 1148, 466), radius=28)

    emblem = _draw_trophy_badge(104)
    canvas.paste(emblem, (w // 2 - 52, 152), emblem)

    draw = ImageDraw.Draw(canvas)
    title_font = _font(38, bold=True)
    sub_font = _font(22, bold=False)
    _draw_centered_text(
        draw, w / 2, 304, "There's no active daily race", title_font, TEXT_DARK
    )
    _draw_centered_text(
        draw,
        w / 2,
        356,
        "Group owners can launch a 24-hour Top-Chatter Race via /daily in bot DM.",
        sub_font,
        TEXT_MUTED,
    )

    out = io.BytesIO()
    canvas.convert("RGB").save(out, format="PNG", optimize=True)
    return out.getvalue()


def _render_top10_board_png(
    *,
    title_bold: str,
    title_muted: str,
    group_title: str,
    group_username: str | None,
    banner_title: str,
    banner_badge: str | None,
    entries: list[dict[str, object]],
    avatars: dict[int, bytes | None],
    highlight_top_n: int = 3,
    empty_message: str = "No chat messages recorded yet.",
) -> bytes:
    if Image is None:
        raise RuntimeError("Pillow is required to render leaderboard cards")

    rows = entries[:10]
    row_h = 72
    row_gap = 12
    header_h = 100
    banner_h = 98
    list_top = header_h + banner_h + 14
    body_h = max(210, len(rows) * (row_h + row_gap) - row_gap) if rows else 220
    w = 1200
    h = list_top + body_h + 44

    canvas = _new_graphite_canvas(w, h)
    _draw_header(canvas, title_bold, title_muted, group_username, group_title)

    # Summary / Prize Strip Card
    _draw_rounded_card(canvas, (52, header_h, 1148, header_h + banner_h), radius=24)
    icon_badge = _draw_trophy_badge(56) if "Race" in title_bold else _draw_glyph_badge("#", 56)
    canvas.paste(icon_badge, (76, header_h + 21), icon_badge)

    draw = ImageDraw.Draw(canvas)
    b_font = _font(24, bold=True)
    safe_b_title = _fit_text(draw, _clean_text(banner_title, title_bold), b_font, 680)
    draw.text((150, header_h + 35), safe_b_title, font=b_font, fill=TEXT_DARK)

    if banner_badge:
        tag_font = _font(19, bold=True)
        safe_tag = _fit_text(draw, _clean_text(banner_badge), tag_font, 280)
        tw, _ = _text_size(draw, safe_tag, tag_font)
        pw = max(110, tw + 36)
        ph = 38
        px = 1122 - pw
        py = header_h + 30
        pill = Image.new("RGBA", (pw * 2, ph * 2), (0, 0, 0, 0))
        pd = ImageDraw.Draw(pill)
        pd.rounded_rectangle(
            (0, 0, pw * 2 - 1, ph * 2 - 1),
            radius=38,
            fill=(*SOFT_PINK_BG, 255),
        )
        pill_img = pill.resize((pw, ph), Image.Resampling.LANCZOS)
        canvas.paste(pill_img, (px, py), pill_img)
        draw = ImageDraw.Draw(canvas)
        _draw_centered_text(draw, px + pw / 2, py + ph / 2, safe_tag, tag_font, SOFT_PINK_TEXT)

    if not rows:
        _draw_rounded_card(canvas, (52, list_top, 1148, list_top + 200), radius=26)
        draw = ImageDraw.Draw(canvas)
        _draw_centered_text(
            draw, w / 2, list_top + 100, empty_message, _font(24, bold=True), TEXT_MUTED
        )
        out = io.BytesIO()
        canvas.convert("RGB").save(out, format="PNG", optimize=True)
        return out.getvalue()

    rank_font = _font(21, bold=True)
    name_font = _font(24, bold=True)
    handle_font = _font(18, bold=False)
    count_font = _font(26, bold=True)
    unit_font = _font(18, bold=False)

    for idx, entry in enumerate(rows, start=1):
        ry = list_top + (idx - 1) * (row_h + row_gap)
        _draw_rounded_card(canvas, (52, ry, 1148, ry + row_h), radius=20)

        # Rank Pill (#1..#N)
        is_featured = idx <= highlight_top_n
        if is_featured:
            r_badge = _make_crimson_gradient((58, 44), radius=14)
            rd = ImageDraw.Draw(r_badge)
            _draw_centered_text(rd, 29, 22, f"#{idx}", rank_font, TEXT_WHITE)
        else:
            r_badge = Image.new("RGBA", (58 * 2, 44 * 2), (0, 0, 0, 0))
            rd = ImageDraw.Draw(r_badge)
            rd.rounded_rectangle((0, 0, 115, 87), radius=28, fill=(*SLATE_PILL_BG, 255))
            r_badge = r_badge.resize((58, 44), Image.Resampling.LANCZOS)
            rd = ImageDraw.Draw(r_badge)
            _draw_centered_text(rd, 29, 22, f"#{idx}", rank_font, SLATE_PILL_TEXT)
        canvas.paste(r_badge, (76, ry + 14), r_badge)

        uid = int(entry.get("user_id", 0))
        fname = _clean_text(str(entry.get("first_name") or ""), f"User {uid}")
        uname = str(entry.get("username") or "").strip().lstrip("@")
        msg_count = int(entry.get("message_count") or 0)

        avatar = _make_circular_avatar(avatars.get(uid), fname, 46)
        canvas.paste(avatar, (152, ry + 13), avatar)

        draw = ImageDraw.Draw(canvas)
        safe_name = _fit_text(draw, fname, name_font, 430)
        if uname:
            draw.text((214, ry + 12), safe_name, font=name_font, fill=TEXT_DARK)
            safe_u = _fit_text(draw, f"@{uname}", handle_font, 430)
            draw.text((214, ry + 41), safe_u, font=handle_font, fill=TEXT_MUTED)
        else:
            draw.text((214, ry + 23), safe_name, font=name_font, fill=TEXT_DARK)

        # Right message count
        cnt_str = f"{msg_count:,}"
        unit_str = "msg" if msg_count == 1 else "msgs"
        uw, _ = _text_size(draw, unit_str, unit_font)
        cw, _ = _text_size(draw, cnt_str, count_font)
        right_edge = 1118
        draw.text((right_edge - uw, ry + 25), unit_str, font=unit_font, fill=TEXT_MUTED)
        draw.text(
            (right_edge - uw - 8 - cw, ry + 21),
            cnt_str,
            font=count_font,
            fill=CRIMSON_TOP if is_featured else TEXT_DARK,
        )

    out = io.BytesIO()
    canvas.convert("RGB").save(out, format="PNG", optimize=True)
    return out.getvalue()


def render_daily_race_top10_png(
    *,
    group_title: str,
    group_username: str | None,
    gift_label: str,
    top_n: int,
    time_left_label: str,
    entries: list[dict[str, object]],
    avatars: dict[int, bytes | None] | None = None,
) -> bytes:
    """Renders the Top 10 Daily Race PNG card in the white/crimson Rank Card style."""
    clean_gift = _clean_text(gift_label, f"Top {top_n} Gift Race")
    win_plural = "Winner" if top_n == 1 else "Winners"
    banner_title = f"Prize: {clean_gift}  ·  Top {top_n} {win_plural}"
    return _render_top10_board_png(
        title_bold="Daily Race",
        title_muted="Top 10",
        group_title=group_title,
        group_username=group_username,
        banner_title=banner_title,
        banner_badge=time_left_label,
        entries=entries,
        avatars=avatars or {},
        highlight_top_n=max(1, min(int(top_n), 10)),
        empty_message="Race is active — start chatting to take #1!",
    )


def render_group_leaderboard_png(
    *,
    group_title: str,
    group_username: str | None,
    total_members: int,
    entries: list[dict[str, object]],
    avatars: dict[int, bytes | None] | None = None,
) -> bytes:
    """Renders the normal Top 10 Group Leaderboard PNG card."""
    badge = f"{max(0, int(total_members)):,} ranked"
    return _render_top10_board_png(
        title_bold="Group",
        title_muted="Leaderboard",
        group_title=group_title,
        group_username=group_username,
        banner_title="Top 10 Most Active Chatters",
        banner_badge=badge,
        entries=entries,
        avatars=avatars or {},
        highlight_top_n=3,
        empty_message="No group chat activity recorded yet.",
    )


def _draw_star_badge(size: int = 66) -> Image.Image:
    s = 2
    over = Image.new("RGBA", (size * s, size * s), (0, 0, 0, 0))
    d = ImageDraw.Draw(over)
    cx = cy = (size * s) / 2
    import math

    pts = []
    outer_r = size * s * 0.44
    inner_r = size * s * 0.20
    for i in range(10):
        angle = math.radians(-90 + i * 36)
        r = outer_r if i % 2 == 0 else inner_r
        pts.append((cx + math.cos(angle) * r, cy + math.sin(angle) * r))
    d.polygon(pts, fill=(*CRIMSON_TOP, 255))
    return over.resize((size, size), Image.Resampling.LANCZOS)


def _draw_gift_badge_icon(size: int = 66) -> Image.Image:
    s = 2
    over = Image.new("RGBA", (size * s, size * s), (0, 0, 0, 0))
    d = ImageDraw.Draw(over)
    pad = int(12 * s)
    w = size * s
    # Gift box base
    d.rounded_rectangle(
        (pad, int(w * 0.40), w - pad, w - pad),
        radius=8 * s,
        fill=(*CRIMSON_TOP, 255),
    )
    # Lid
    d.rounded_rectangle(
        (pad - 4 * s, int(w * 0.27), w - pad + 4 * s, int(w * 0.44)),
        radius=6 * s,
        fill=(*CRIMSON_BOTTOM, 255),
    )
    # Vertical & horizontal ribbons
    mid = w // 2
    rw = 5 * s
    d.rectangle((mid - rw, int(w * 0.27), mid + rw, w - pad), fill=(255, 255, 255, 235))
    # Bow loops
    d.ellipse((mid - 16 * s, int(w * 0.14), mid + 1 * s, int(w * 0.30)), outline=(*CRIMSON_TOP, 255), width=4 * s)
    d.ellipse((mid - 1 * s, int(w * 0.14), mid + 16 * s, int(w * 0.30)), outline=(*CRIMSON_TOP, 255), width=4 * s)
    return over.resize((size, size), Image.Resampling.LANCZOS)


def render_user_stats_card_png(
    *,
    user_id: int,
    first_name: str,
    username: str | None,
    total_stars_spent: int,
    airdrops_hosted: int,
    active_airdrops: int,
    total_airdrop_entries: int,
    daily_deposits: int,
    daily_stars: int,
    sendgifts_orders: int,
    sendgifts_stars: int,
    avatar_bytes: bytes | None = None,
) -> bytes:
    """Renders the minimalist Host Stats Card PNG in the Graphite & Ivory + Crimson theme."""
    if Image is None:
        raise RuntimeError("Pillow is required to render stats cards")

    w, h = 1280, 568
    canvas = _new_graphite_canvas(w, h)
    _draw_header(
        canvas,
        "Host",
        "Stats",
        None,
        "Elite Gifts",
        show_logo=True,
        show_title=True,
        margin_x=49,
        top_y=39,
        logo_size=48,
    )

    # Main Profile Hero Card (matches Rank Card proportions)
    _draw_rounded_card(canvas, (49, 113, 1231, 355), radius=30)
    display_name = _clean_text(first_name, f"User {user_id}")
    avatar = _make_circular_avatar(avatar_bytes, display_name, 168)
    canvas.paste(avatar, (87, 150), avatar)

    draw = ImageDraw.Draw(canvas)
    name_font = _font(54, bold=True)
    handle_font = _font(28, bold=False)
    safe_name = _fit_text(draw, display_name, name_font, 560)
    handle_text = (
        f"@{username.strip().lstrip('@')}"
        if username and username.strip()
        else f"User ID {user_id}"
    )
    safe_handle = _fit_text(draw, handle_text, handle_font, 560)
    draw.text((294, 174), safe_name, font=name_font, fill=TEXT_DARK)
    draw.text((294, 246), safe_handle, font=handle_font, fill=TEXT_MUTED)

    # Right Crimson Hero Tile: Total Stars Spent
    stars_val = max(0, int(total_stars_spent))
    stars_str = f"{stars_val:,}"
    tile_w = 304
    stars_box = _make_crimson_gradient((tile_w, 180), radius=32)
    sb_draw = ImageDraw.Draw(stars_box)
    lbl_font = _font(21, bold=True)
    val_size = 58 if len(stars_str) <= 5 else (48 if len(stars_str) <= 7 else 38)
    val_font = _font(val_size, bold=True)
    _draw_centered_text(sb_draw, tile_w / 2, 50, "Stars Spent", lbl_font, TEXT_WHITE_SOFT)
    _draw_centered_text(sb_draw, tile_w / 2, 114, stars_str, val_font, TEXT_WHITE)
    canvas.paste(stars_box, (1231 - 39 - tile_w, 144), stars_box)

    # Bottom 3-Column Clean Ivory Stat Cards
    gap = 20
    left = 49
    total_w = 1231 - left
    card_w = (total_w - gap * 2) // 3
    y1, y2 = 376, 531

    tiles = [
        (
            "Airdrops Hosted",
            f"{max(0, int(airdrops_hosted)):,}",
            f"{active_airdrops} active · {total_airdrop_entries:,} entries"
            if active_airdrops > 0
            else f"{total_airdrop_entries:,} total entries",
            _draw_gift_badge_icon(64),
        ),
        (
            "Daily Races",
            f"{max(0, int(daily_deposits)):,}",
            f"{max(0, int(daily_stars)):,} stars funded",
            _draw_trophy_badge(64),
        ),
        (
            "Direct Gifts",
            f"{max(0, int(sendgifts_orders)):,}",
            f"{max(0, int(sendgifts_stars)):,} stars sent",
            _draw_star_badge(64),
        ),
    ]

    stat_lbl_font = _font(20, bold=False)
    stat_num_font = _font(42, bold=True)
    stat_sub_font = _font(19, bold=False)

    for idx, (label, big_val, sub_txt, icon_img) in enumerate(tiles):
        cx1 = left + idx * (card_w + gap)
        cx2 = cx1 + card_w
        _draw_rounded_card(canvas, (cx1, y1, cx2, y2), radius=26)
        canvas.paste(icon_img, (cx1 + 26, y1 + 45), icon_img)
        draw = ImageDraw.Draw(canvas)
        tx = cx1 + 106
        max_tw = (cx2 - 22) - tx
        draw.text((tx, y1 + 30), label, font=stat_lbl_font, fill=TEXT_MUTED)
        draw.text((tx, y1 + 58), _fit_text(draw, big_val, stat_num_font, max_tw), font=stat_num_font, fill=TEXT_DARK)
        draw.text((tx, y1 + 108), _fit_text(draw, sub_txt, stat_sub_font, max_tw), font=stat_sub_font, fill=TEXT_MUTED)

    out = io.BytesIO()
    canvas.convert("RGB").save(out, format="PNG", optimize=True)
    return out.getvalue()

