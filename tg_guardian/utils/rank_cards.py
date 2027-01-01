from __future__ import annotations

import asyncio
import io
import logging
import math
import re
import time
import unicodedata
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

# Unified dark burgundy-obsidian glassmorphic design tokens matching /eligibility
BG_CANVAS = (29, 9, 17)
BG_CANVAS_TOP = (42, 14, 25)
BG_CANVAS_MID = (29, 9, 17)
BG_CANVAS_BOTTOM = (34, 10, 20)
GLOW_CRIMSON = (208, 32, 82)

HEADER_LIGHT = (255, 255, 255)
HEADER_MUTED = (202, 184, 192)

GLASS_FILL = (255, 255, 255, 18)
GLASS_FILL_ALT = (255, 255, 255, 13)
GLASS_BORDER = (0, 0, 0, 0)
CARD_SHADOW = (10, 3, 6)

CRIMSON_TOP = (225, 29, 72)
CRIMSON_BOTTOM = (136, 19, 55)
EMERALD = (52, 224, 161)
ROSE_WARN = (251, 113, 133)

SOFT_PINK_BG = (112, 24, 52, 220)
SOFT_PINK_TEXT = (255, 210, 222)
SLATE_PILL_BG = (255, 255, 255, 22)
SLATE_PILL_TEXT = (228, 214, 220)

TEXT_PRIMARY = (255, 255, 255)
TEXT_MUTED = (196, 178, 186)
TEXT_WHITE = (255, 255, 255)
TEXT_WHITE_SOFT = (255, 220, 228)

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
    fill: tuple[int, int, int, int] = GLASS_FILL,
    border: tuple[int, int, int, int] = GLASS_BORDER,
) -> None:
    """Alpha-composites a frosted dark-burgundy glass card onto the canvas."""
    x1, y1, x2, y2 = box
    w = x2 - x1
    h = y2 - y1
    scale = 2
    layer = Image.new("RGBA", (w * scale, (h + 6) * scale), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.rounded_rectangle(
        (0, 3 * scale, w * scale - 1, (h + 3) * scale - 1),
        radius=radius * scale,
        fill=(*CARD_SHADOW, 110),
    )
    has_border = bool(border and len(border) == 4 and border[3] > 0)
    d.rounded_rectangle(
        (0, 0, w * scale - 1, h * scale - 1),
        radius=radius * scale,
        fill=fill,
        outline=border if has_border else None,
        width=scale if has_border else 0,
    )
    out = layer.resize((w, h + 6), Image.Resampling.LANCZOS)
    canvas.alpha_composite(out, (x1, y1))


def _new_burgundy_canvas(w: int, h: int) -> Image.Image:
    """Creates the deep burgundy-obsidian glassmorphic backdrop with soft crimson glow."""
    img = Image.new("RGBA", (w, h), (*BG_CANVAS, 255))
    px = img.load()
    assert px is not None
    r1, g1, b1 = BG_CANVAS_TOP
    r2, g2, b2 = BG_CANVAS_MID
    r3, g3, b3 = BG_CANVAS_BOTTOM
    gx, gy = w * 0.20, h * 0.14
    gr_sq = float(max(w, h) * 0.56) ** 2
    gr, gg, gb = GLOW_CRIMSON
    denom_y = max(1, h - 1)
    for y in range(h):
        ty = y / denom_y
        if ty < 0.55:
            lt = ty / 0.55
            br = r1 + (r2 - r1) * lt
            bg = g1 + (g2 - g1) * lt
            bb = b1 + (b2 - b1) * lt
        else:
            lt = (ty - 0.55) / 0.45
            br = r2 + (r3 - r2) * lt
            bg = g2 + (g3 - g2) * lt
            bb = b2 + (b3 - b2) * lt
        dy_sq = (y - gy) ** 2
        for x in range(w):
            dist_sq = (x - gx) ** 2 + dy_sq
            if dist_sq < gr_sq:
                strength = (1.0 - math.sqrt(dist_sq / gr_sq)) ** 1.6 * 0.28
                cr = int(min(255, br + (gr - br) * strength))
                cg = int(min(255, bg + (gg - bg) * strength))
                cb = int(min(255, bb + (gb - bb) * strength))
            else:
                cr, cg, cb = int(br), int(bg), int(bb)
            px[x, y] = (cr, cg, cb, 255)
    return img


def _new_graphite_canvas(w: int, h: int) -> Image.Image:
    """Backward-compatible alias delegating to the unified dark burgundy canvas."""
    return _new_burgundy_canvas(w, h)


def _draw_group_pill(canvas: Image.Image, group_tag: str, right_x: int, top_y: int) -> None:
    draw = ImageDraw.Draw(canvas)
    pill_font = _font(21, bold=True)
    safe_tag = _fit_text(draw, _clean_text(group_tag, "Group"), pill_font, 420)
    tw, _ = _text_size(draw, safe_tag, pill_font)
    pw = max(120, tw + 48)
    ph = 44
    pill = _make_crimson_gradient((pw, ph), radius=22)
    px = right_x - pw
    canvas.alpha_composite(pill, (px, top_y))
    pd = ImageDraw.Draw(canvas)
    _draw_centered_text(pd, px + pw / 2, top_y + ph / 2, safe_tag, pill_font, TEXT_WHITE)


def _build_bot_logo_icon(size: int = 54) -> Image.Image:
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
            out = src.resize((ss, ss), Image.Resampling.LANCZOS)
            loaded = True
        except Exception:
            loaded = False

    if not loaded:
        d = ImageDraw.Draw(out)
        d.rounded_rectangle(
            (0, 0, ss - 1, ss - 1),
            radius=radius,
            fill=(247, 244, 237, 255),
        )
        pad = int(ss * 0.20)
        d.rounded_rectangle(
            (pad, int(ss * 0.26), ss - pad, int(ss * 0.78)),
            radius=int(ss * 0.10),
            fill=(24, 10, 16, 255),
        )
        d.polygon(
            [(pad, int(ss * 0.36)), (pad, int(ss * 0.20)), (int(ss * 0.38), int(ss * 0.30))],
            fill=(24, 10, 16, 255),
        )
        d.polygon(
            [(ss - pad, int(ss * 0.36)), (ss - pad, int(ss * 0.20)), (int(ss * 0.62), int(ss * 0.30))],
            fill=(24, 10, 16, 255),
        )
        for ex in (int(ss * 0.35), int(ss * 0.65)):
            d.pieslice(
                (ex - int(ss * 0.08), int(ss * 0.56), ex + int(ss * 0.08), int(ss * 0.68)),
                start=180,
                end=360,
                fill=(255, 255, 255, 255),
            )
        cx, cy = ss // 2, int(ss * 0.36)
        bw, bh = int(ss * 0.18), int(ss * 0.10)
        d.polygon(
            [(cx, cy), (cx - bw, cy - bh), (cx - bw, cy + bh)],
            fill=(*CRIMSON_TOP, 255),
        )
        d.polygon(
            [(cx, cy), (cx + bw, cy - bh), (cx + bw, cy + bh)],
            fill=(*CRIMSON_TOP, 255),
        )
        kr = int(ss * 0.055)
        d.rounded_rectangle(
            (cx - kr, cy - kr, cx + kr, cy + kr),
            radius=max(3, kr // 2),
            fill=(*CRIMSON_BOTTOM, 255),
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
        canvas.alpha_composite(logo_img, (x, logo_y))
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
    badge.alpha_composite(icon, (0, 0))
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
    d.rounded_rectangle(
        (cx - 15 * s, cy - 18 * s, cx + 15 * s, cy + 4 * s),
        radius=8 * s,
        fill=(255, 255, 255, 255),
    )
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
    d.rectangle((cx - 3 * s, cy + 3 * s, cx + 3 * s, cy + 13 * s), fill=(255, 255, 255, 255))
    d.rounded_rectangle(
        (cx - 12 * s, cy + 12 * s, cx + 12 * s, cy + 18 * s),
        radius=3 * s,
        fill=(255, 255, 255, 255),
    )
    icon = over.resize((size, size), Image.Resampling.LANCZOS)
    badge.alpha_composite(icon, (0, 0))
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
    """Renders the Member Rank Card PNG in the unified dark burgundy glassmorphic theme."""
    if Image is None:
        raise RuntimeError("Pillow is required to render rank cards")

    w, h = 1280, 568
    canvas = _new_burgundy_canvas(w, h)
    _draw_header(
        canvas,
        "Member",
        "Rank",
        group_username,
        group_title,
        show_logo=True,
        show_title=True,
        margin_x=49,
        top_y=39,
        logo_size=46,
    )

    _draw_rounded_card(canvas, (49, 113, 1231, 355), radius=30)
    display_name = _clean_text(first_name, f"User {user_id}")
    avatar = _make_circular_avatar(avatar_bytes, display_name, 172)
    canvas.alpha_composite(avatar, (87, 148))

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
    draw.text((296, 176), safe_name, font=name_font, fill=TEXT_PRIMARY)
    draw.text((296, 248), safe_handle, font=handle_font, fill=TEXT_MUTED)

    rank_box = _make_crimson_gradient((180, 180), radius=32)
    rb_draw = ImageDraw.Draw(rank_box)
    rank_label_font = _font(22, bold=True)
    rank_val_font = _font(66 if (rank is None or rank < 100) else 52, bold=True)
    rank_str = f"#{rank}" if rank is not None else "#—"
    _draw_centered_text(rb_draw, 90, 50, "Rank", rank_label_font, TEXT_WHITE_SOFT)
    _draw_centered_text(rb_draw, 90, 114, rank_str, rank_val_font, TEXT_WHITE)
    canvas.alpha_composite(rank_box, (1012, 144))

    _draw_rounded_card(canvas, (49, 376, 629, 531), radius=28)
    _draw_rounded_card(canvas, (651, 376, 1231, 531), radius=28)

    msg_badge = _draw_chat_bubble_icon(78)
    canvas.alpha_composite(msg_badge, (83, 414))
    standing_badge = _draw_glyph_badge("#", 78)
    canvas.alpha_composite(standing_badge, (685, 414))

    draw = ImageDraw.Draw(canvas)
    stat_lbl_font = _font(22, bold=False)
    stat_num_font = _font(42, bold=True)
    stat_sub_font = _font(25, bold=False)

    draw.text((186, 412), "Messages Sent", font=stat_lbl_font, fill=TEXT_MUTED)
    msgs_str = f"{max(0, int(messages_sent)):,}"
    draw.text((186, 447), msgs_str, font=stat_num_font, fill=TEXT_PRIMARY)
    mw, _ = _text_size(draw, msgs_str, stat_num_font)
    msg_unit = "message" if messages_sent == 1 else "messages"
    draw.text((186 + mw + 10, 461), msg_unit, font=stat_sub_font, fill=TEXT_MUTED)

    draw.text((788, 412), "Standing", font=stat_lbl_font, fill=TEXT_MUTED)
    standing_main = f"#{rank}" if rank is not None else "Unranked"
    draw.text((788, 447), standing_main, font=stat_num_font, fill=TEXT_PRIMARY)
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
    """Renders dark burgundy glass card PNG when no 24h daily race is currently running."""
    if Image is None:
        raise RuntimeError("Pillow is required to render daily race cards")

    w, h = 1200, 520
    canvas = _new_burgundy_canvas(w, h)
    _draw_header(canvas, "Daily Race", "Status", group_username, group_title)
    _draw_rounded_card(canvas, (52, 108, 1148, 466), radius=28)

    emblem = _draw_trophy_badge(104)
    canvas.alpha_composite(emblem, (w // 2 - 52, 152))

    draw = ImageDraw.Draw(canvas)
    title_font = _font(38, bold=True)
    sub_font = _font(22, bold=False)
    _draw_centered_text(
        draw, w / 2, 304, "There's no active daily race", title_font, TEXT_PRIMARY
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

    canvas = _new_burgundy_canvas(w, h)
    _draw_header(canvas, title_bold, title_muted, group_username, group_title)

    # Frosted summary / prize strip card
    _draw_rounded_card(canvas, (52, header_h, 1148, header_h + banner_h), radius=24)
    icon_badge = _draw_trophy_badge(56) if "Race" in title_bold else _draw_glyph_badge("#", 56)
    canvas.alpha_composite(icon_badge, (76, header_h + 21))

    draw = ImageDraw.Draw(canvas)
    b_font = _font(24, bold=True)
    safe_b_title = _fit_text(draw, _clean_text(banner_title, title_bold), b_font, 680)
    draw.text((150, header_h + 35), safe_b_title, font=b_font, fill=TEXT_PRIMARY)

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
            fill=SOFT_PINK_BG,
        )
        pill_img = pill.resize((pw, ph), Image.Resampling.LANCZOS)
        canvas.alpha_composite(pill_img, (px, py))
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
        _draw_rounded_card(
            canvas,
            (52, ry, 1148, ry + row_h),
            radius=20,
            fill=GLASS_FILL if idx <= highlight_top_n else GLASS_FILL_ALT,
        )

        is_featured = idx <= highlight_top_n
        if is_featured:
            r_badge = _make_crimson_gradient((58, 44), radius=14)
            rd = ImageDraw.Draw(r_badge)
            _draw_centered_text(rd, 29, 22, f"#{idx}", rank_font, TEXT_WHITE)
        else:
            r_badge = Image.new("RGBA", (58 * 2, 44 * 2), (0, 0, 0, 0))
            rd = ImageDraw.Draw(r_badge)
            rd.rounded_rectangle(
                (0, 0, 115, 87),
                radius=28,
                fill=SLATE_PILL_BG,
            )
            r_badge = r_badge.resize((58, 44), Image.Resampling.LANCZOS)
            rd = ImageDraw.Draw(r_badge)
            _draw_centered_text(rd, 29, 22, f"#{idx}", rank_font, SLATE_PILL_TEXT)
        canvas.alpha_composite(r_badge, (76, ry + 14))

        uid = int(entry.get("user_id", 0))
        fname = _clean_text(str(entry.get("first_name") or ""), f"User {uid}")
        uname = str(entry.get("username") or "").strip().lstrip("@")
        msg_count = int(entry.get("message_count") or 0)

        avatar = _make_circular_avatar(avatars.get(uid), fname, 46)
        canvas.alpha_composite(avatar, (152, ry + 13))

        draw = ImageDraw.Draw(canvas)
        safe_name = _fit_text(draw, fname, name_font, 430)
        if uname:
            draw.text((214, ry + 12), safe_name, font=name_font, fill=TEXT_PRIMARY)
            safe_u = _fit_text(draw, f"@{uname}", handle_font, 430)
            draw.text((214, ry + 41), safe_u, font=handle_font, fill=TEXT_MUTED)
        else:
            draw.text((214, ry + 23), safe_name, font=name_font, fill=TEXT_PRIMARY)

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
            fill=EMERALD if idx == 1 else (ROSE_WARN if is_featured else TEXT_PRIMARY),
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
    """Renders the Top 10 Daily Race PNG card in the dark burgundy glassmorphic theme."""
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


def _clean_leaderboard_name(
    raw_first_name: str | None, username: str | None, user_id: int
) -> tuple[str, str | None]:
    """Sanitizes display names for leaderboard rendering without broken combining glyphs."""
    uname = (username or "").strip().lstrip("@")
    cleaned = _clean_text(raw_first_name, "")
    # Remove isolated combining marks (e.g. ◌̈) that render as dotted circles in DejaVu
    cleaned = "".join(
        ch for ch in unicodedata.normalize("NFC", cleaned) if unicodedata.category(ch) != "Mn"
    ).strip()
    has_alnum = any(ch.isalnum() for ch in cleaned)
    if not cleaned or not has_alnum:
        if uname:
            return f"@{uname}", None
        return f"User {user_id}", None
    return cleaned, (f"@{uname}" if uname else None)


def _draw_ringed_avatar(
    avatar_bytes: bytes | None,
    display_name: str,
    diameter: int,
    ring_color: tuple[int, int, int, int],
    ring_width: int = 3,
) -> Image.Image:
    total = diameter + ring_width * 2 + 4
    scale = 2
    st = total * scale
    out = Image.new("RGBA", (st, st), (0, 0, 0, 0))
    d = ImageDraw.Draw(out)
    d.ellipse(
        (2, 2, st - 3, st - 3),
        outline=ring_color,
        width=ring_width * scale,
    )
    out = out.resize((total, total), Image.Resampling.LANCZOS)
    inner = _make_circular_avatar(avatar_bytes, display_name, diameter)
    offset = (total - diameter) // 2
    out.alpha_composite(inner, (offset, offset))
    return out


def render_group_leaderboard_png(
    *,
    group_title: str,
    group_username: str | None,
    total_members: int,
    entries: list[dict[str, object]],
    avatars: dict[int, bytes | None] | None = None,
) -> bytes:
    """Renders a sleek widescreen Top 10 Group Leaderboard PNG card (podium + 2-col table)."""
    if Image is None:
        raise RuntimeError("Pillow is required to render leaderboard cards")

    avatars_map = avatars or {}
    rows = entries[:10]
    w = 1280
    margin_x = 49
    inner_w = w - margin_x * 2  # 1182
    ranked_total = max(len(rows), max(0, int(total_members)))

    if not rows:
        h = 460
        canvas = _new_burgundy_canvas(w, h)
        _draw_header(
            canvas,
            "Group",
            "Leaderboard",
            group_username,
            group_title,
            margin_x=margin_x,
            top_y=36,
            logo_size=46,
        )
        _draw_rounded_card(canvas, (margin_x, 112, w - margin_x, h - 44), radius=28)
        emblem = _draw_trophy_badge(86)
        canvas.alpha_composite(emblem, (w // 2 - 43, 162))
        draw = ImageDraw.Draw(canvas)
        _draw_centered_text(
            draw,
            w / 2,
            294,
            "No group chat activity recorded yet.",
            _font(30, bold=True),
            TEXT_PRIMARY,
        )
        _draw_centered_text(
            draw,
            w / 2,
            340,
            "Start chatting in the group to climb the Top 10 leaderboard.",
            _font(20, bold=False),
            TEXT_MUTED,
        )
        out = io.BytesIO()
        canvas.convert("RGB").save(out, format="PNG", optimize=True)
        return out.getvalue()

    top_three = rows[:3]
    rest = rows[3:10]
    max_msgs = max(1, int(rows[0].get("message_count") or 1))

    # Layout heights
    sub_y = 98
    podium_top = 146
    podium_h = 278
    rest_top = podium_top + podium_h + 18
    row_h = 64
    panel_pad_y = 14
    num_grid_rows = math.ceil(len(rest) / 2) if rest else 0
    panel_h = (num_grid_rows * row_h + panel_pad_y * 2) if rest else 0
    h = (rest_top + panel_h + 36) if rest else (podium_top + podium_h + 40)

    canvas = _new_burgundy_canvas(w, h)
    _draw_header(
        canvas,
        "Group",
        "Leaderboard",
        group_username,
        group_title,
        margin_x=margin_x,
        top_y=34,
        logo_size=46,
    )

    # Clean sub-header line + ranked pill (replaces old clunky banner box)
    draw = ImageDraw.Draw(canvas)
    sub_font = _font(21, bold=False)
    sub_lbl = "Top 10 Most Active Chatters"
    draw.text((margin_x + 2, sub_y + 4), sub_lbl, font=sub_font, fill=TEXT_MUTED)
    sw, _ = _text_size(draw, sub_lbl, sub_font)

    pill_font = _font(17, bold=True)
    ranked_txt = f"{ranked_total:,} ranked"
    rw, _ = _text_size(draw, ranked_txt, pill_font)
    pw, ph = rw + 26, 30
    px = margin_x + sw + 18
    py = sub_y + 2
    pill_layer = Image.new("RGBA", (pw * 2, ph * 2), (0, 0, 0, 0))
    pd = ImageDraw.Draw(pill_layer)
    pd.rounded_rectangle(
        (0, 0, pw * 2 - 1, ph * 2 - 1),
        radius=30,
        fill=SOFT_PINK_BG,
    )
    canvas.alpha_composite(pill_layer.resize((pw, ph), Image.Resampling.LANCZOS), (px, py))
    draw = ImageDraw.Draw(canvas)
    _draw_centered_text(draw, px + pw / 2, py + ph / 2, ranked_txt, pill_font, SOFT_PINK_TEXT)

    # Right-aligned hint
    hint_font = _font(18, bold=False)
    hint_txt = "Top active members · Live message count"
    hw, _ = _text_size(draw, hint_txt, hint_font)
    draw.text((w - margin_x - hw, sub_y + 6), hint_txt, font=hint_font, fill=(176, 156, 166))

    # --- TOP 3 PODIUM SECTION ---
    podium_gap = 18
    if len(top_three) == 1:
        podium_slots = [(1, top_three[0], margin_x + (inner_w - 440) // 2, podium_top, 440, podium_h)]
    elif len(top_three) == 2:
        pw2 = (inner_w - podium_gap) // 2
        podium_slots = [
            (1, top_three[0], margin_x, podium_top, pw2, podium_h),
            (2, top_three[1], margin_x + pw2 + podium_gap, podium_top + 12, pw2, podium_h - 12),
        ]
    else:
        side_w = 362
        center_w = inner_w - side_w * 2 - podium_gap * 2  # 422
        podium_slots = [
            (2, top_three[1], margin_x, podium_top + 18, side_w, podium_h - 18),
            (1, top_three[0], margin_x + side_w + podium_gap, podium_top, center_w, podium_h),
            (3, top_three[2], margin_x + side_w + center_w + podium_gap * 2, podium_top + 18, side_w, podium_h - 18),
        ]

    badge_font = _font(19, bold=True)
    pod_name_font_1 = _font(26, bold=True)
    pod_name_font_side = _font(23, bold=True)
    pod_handle_font = _font(17, bold=False)
    pod_num_font_1 = _font(36, bold=True)
    pod_num_font_side = _font(30, bold=True)
    pod_unit_font = _font(17, bold=False)

    for rank_num, entry, cx, cy, cw, ch in podium_slots:
        is_first = rank_num == 1
        card_fill = (255, 255, 255, 24) if is_first else GLASS_FILL
        _draw_rounded_card(canvas, (cx, cy, cx + cw, cy + ch), radius=26, fill=card_fill, border=GLASS_BORDER)

        uid = int(entry.get("user_id", 0))
        raw_fn = str(entry.get("first_name") or "")
        raw_un = str(entry.get("username") or "").strip().lstrip("@") or None
        msg_count = int(entry.get("message_count") or 0)
        disp_name, sub_handle = _clean_leaderboard_name(raw_fn, raw_un, uid)

        # Rank pill in top-left + subtle top accent dot
        if is_first:
            rb = _make_crimson_gradient((78, 34), radius=17)
            rd = ImageDraw.Draw(rb)
            _draw_centered_text(rd, 39, 17, "#1", badge_font, TEXT_WHITE)
        else:
            rb = Image.new("RGBA", (68 * 2, 34 * 2), (0, 0, 0, 0))
            rd = ImageDraw.Draw(rb)
            rd.rounded_rectangle(
                (0, 0, 135, 67),
                radius=34,
                fill=(255, 255, 255, 26),
            )
            rb = rb.resize((68, 34), Image.Resampling.LANCZOS)
            rd = ImageDraw.Draw(rb)
            _draw_centered_text(rd, 34, 17, f"#{rank_num}", badge_font, TEXT_WHITE_SOFT)
        canvas.alpha_composite(rb, (cx + 18, cy + 16))

        # Ringed Avatar centered horizontally
        av_dia = 86 if is_first else 74
        ring_col = (
            (*EMERALD, 235)
            if is_first
            else ((*ROSE_WARN, 200) if rank_num == 2 else (*CRIMSON_TOP, 165))
        )
        ringed_av = _draw_ringed_avatar(avatars_map.get(uid), disp_name, av_dia, ring_col, ring_width=3)
        av_x = cx + (cw - ringed_av.width) // 2
        av_y = cy + (22 if is_first else 20)
        canvas.alpha_composite(ringed_av, (av_x, av_y))

        draw = ImageDraw.Draw(canvas)
        center_x = cx + cw / 2
        n_font = pod_name_font_1 if is_first else pod_name_font_side
        safe_n = _fit_text(draw, disp_name, n_font, cw - 44)
        name_y = av_y + ringed_av.height + (22 if is_first else 18)
        _draw_centered_text(draw, center_x, name_y, safe_n, n_font, TEXT_PRIMARY)

        if sub_handle:
            safe_h = _fit_text(draw, sub_handle, pod_handle_font, cw - 44)
            _draw_centered_text(draw, center_x, name_y + 27, safe_h, pod_handle_font, TEXT_MUTED)

        # Bottom message counter + proportional bar
        cnt_str = f"{msg_count:,}"
        unit_str = "msg" if msg_count == 1 else "msgs"
        num_font = pod_num_font_1 if is_first else pod_num_font_side
        nw, _ = _text_size(draw, cnt_str, num_font)
        uw, _ = _text_size(draw, unit_str, pod_unit_font)
        total_stat_w = nw + 8 + uw
        stat_x = cx + (cw - total_stat_w) // 2
        stat_y = cy + ch - (58 if is_first else 52)
        draw.text(
            (stat_x, stat_y),
            cnt_str,
            font=num_font,
            fill=EMERALD if is_first else (ROSE_WARN if rank_num == 2 else TEXT_PRIMARY),
        )
        draw.text(
            (stat_x + nw + 8, stat_y + (12 if is_first else 9)),
            unit_str,
            font=pod_unit_font,
            fill=TEXT_MUTED,
        )

        # Sleek bottom progress bar inside podium card
        bar_pad = 26
        bar_w = cw - bar_pad * 2
        bar_y = cy + ch - 18
        draw.rounded_rectangle((cx + bar_pad, bar_y, cx + bar_pad + bar_w, bar_y + 5), radius=3, fill=(255, 255, 255, 22))
        fill_w = max(18, int(bar_w * min(1.0, msg_count / max_msgs)))
        bar_col = (*EMERALD, 235) if is_first else (*CRIMSON_TOP, 220)
        draw.rounded_rectangle((cx + bar_pad, bar_y, cx + bar_pad + fill_w, bar_y + 5), radius=3, fill=bar_col)

    # --- RANKS #4 TO #10 UNIFIED 2-COLUMN GLASS PANEL ---
    if rest:
        px1, py1, px2, py2 = margin_x, rest_top, w - margin_x, rest_top + panel_h
        _draw_rounded_card(canvas, (px1, py1, px2, py2), radius=26, fill=GLASS_FILL_ALT, border=GLASS_BORDER)

        col_w = inner_w // 2
        mid_x = px1 + col_w
        draw = ImageDraw.Draw(canvas)
        # Hairline vertical center divider
        draw.line((mid_x, py1 + 18, mid_x, py2 - 18), fill=(255, 255, 255, 20), width=1)

        # Horizontal hairline dividers between grid rows
        for r_idx in range(1, num_grid_rows):
            div_y = py1 + panel_pad_y + r_idx * row_h
            draw.line((px1 + 22, div_y, mid_x - 18, div_y), fill=(255, 255, 255, 16), width=1)
            draw.line((mid_x + 18, div_y, px2 - 22, div_y), fill=(255, 255, 255, 16), width=1)

        row_rank_font = _font(17, bold=True)
        row_name_font = _font(20, bold=True)
        row_handle_font = _font(15, bold=False)
        row_cnt_font = _font(22, bold=True)
        row_unit_font = _font(15, bold=False)

        for idx_in_rest, entry in enumerate(rest):
            rank_num = idx_in_rest + 4
            col_idx = 0 if idx_in_rest < num_grid_rows else 1
            row_idx = idx_in_rest if col_idx == 0 else (idx_in_rest - num_grid_rows)

            cell_x = (px1 + 18) if col_idx == 0 else (mid_x + 18)
            cell_w = col_w - 36
            cell_y = py1 + panel_pad_y + row_idx * row_h

            # Compact rank pill (#4..#10)
            rb = Image.new("RGBA", (48 * 2, 32 * 2), (0, 0, 0, 0))
            rd = ImageDraw.Draw(rb)
            rd.rounded_rectangle(
                (0, 0, 95, 63),
                radius=20,
                fill=SLATE_PILL_BG,
            )
            rb = rb.resize((48, 32), Image.Resampling.LANCZOS)
            rd = ImageDraw.Draw(rb)
            _draw_centered_text(rd, 24, 16, f"#{rank_num}", row_rank_font, SLATE_PILL_TEXT)
            canvas.alpha_composite(rb, (cell_x, cell_y + 16))

            uid = int(entry.get("user_id", 0))
            raw_fn = str(entry.get("first_name") or "")
            raw_un = str(entry.get("username") or "").strip().lstrip("@") or None
            msg_count = int(entry.get("message_count") or 0)
            disp_name, sub_handle = _clean_leaderboard_name(raw_fn, raw_un, uid)

            av = _make_circular_avatar(avatars_map.get(uid), disp_name, 42)
            canvas.alpha_composite(av, (cell_x + 58, cell_y + 11))

            draw = ImageDraw.Draw(canvas)
            cnt_str = f"{msg_count:,}"
            unit_str = "msg" if msg_count == 1 else "msgs"
            uw, _ = _text_size(draw, unit_str, row_unit_font)
            cw_num, _ = _text_size(draw, cnt_str, row_cnt_font)
            right_edge = cell_x + cell_w - 6
            num_x = right_edge - uw - 5 - cw_num

            text_x = cell_x + 112
            max_name_w = max(120, num_x - text_x - 16)
            safe_n = _fit_text(draw, disp_name, row_name_font, max_name_w)
            if sub_handle:
                draw.text((text_x, cell_y + 10), safe_n, font=row_name_font, fill=TEXT_PRIMARY)
                safe_h = _fit_text(draw, sub_handle, row_handle_font, max_name_w)
                draw.text((text_x, cell_y + 35), safe_h, font=row_handle_font, fill=TEXT_MUTED)
            else:
                draw.text((text_x, cell_y + 20), safe_n, font=row_name_font, fill=TEXT_PRIMARY)

            draw.text((right_edge - uw, cell_y + 19), unit_str, font=row_unit_font, fill=TEXT_MUTED)
            draw.text((num_x, cell_y + 14), cnt_str, font=row_cnt_font, fill=TEXT_PRIMARY)

            # Subtle mini bar under the count on the right
            mini_bar_w = 88
            mini_bx = right_edge - mini_bar_w
            mini_by = cell_y + 46
            draw.rounded_rectangle((mini_bx, mini_by, right_edge, mini_by + 4), radius=2, fill=(255, 255, 255, 18))
            mini_fill = max(8, int(mini_bar_w * min(1.0, msg_count / max_msgs)))
            draw.rounded_rectangle((right_edge - mini_fill, mini_by, right_edge, mini_by + 4), radius=2, fill=(*CRIMSON_TOP, 200))

        # If odd count (like 7 remaining rows #4-#10 -> 4 left, 3 right), put clean footer callout in empty bottom-right slot
        if len(rest) % 2 == 1:
            empty_x = mid_x + 18
            empty_w = col_w - 36
            empty_y = py1 + panel_pad_y + (num_grid_rows - 1) * row_h
            draw = ImageDraw.Draw(canvas)
            _draw_centered_text(
                draw,
                empty_x + empty_w / 2,
                empty_y + row_h / 2 - 8,
                f"{ranked_total:,} total active chatters",
                _font(17, bold=True),
                TEXT_WHITE_SOFT,
            )
            _draw_centered_text(
                draw,
                empty_x + empty_w / 2,
                empty_y + row_h / 2 + 14,
                "Use /rank to check your personal standing",
                _font(14, bold=False),
                TEXT_MUTED,
            )

    out = io.BytesIO()
    canvas.convert("RGB").save(out, format="PNG", optimize=True)
    return out.getvalue()


def _draw_star_badge(size: int = 66) -> Image.Image:
    s = 2
    over = Image.new("RGBA", (size * s, size * s), (0, 0, 0, 0))
    d = ImageDraw.Draw(over)
    cx = cy = (size * s) / 2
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
    d.rounded_rectangle(
        (pad, int(w * 0.40), w - pad, w - pad),
        radius=8 * s,
        fill=(*CRIMSON_TOP, 255),
    )
    d.rounded_rectangle(
        (pad - 4 * s, int(w * 0.27), w - pad + 4 * s, int(w * 0.44)),
        radius=6 * s,
        fill=(*CRIMSON_BOTTOM, 255),
    )
    mid = w // 2
    rw = 5 * s
    d.rectangle((mid - rw, int(w * 0.27), mid + rw, w - pad), fill=(255, 255, 255, 235))
    d.ellipse((mid - 16 * s, int(w * 0.14), mid + 1 * s, int(w * 0.30)), outline=(*ROSE_WARN, 255), width=4 * s)
    d.ellipse((mid - 1 * s, int(w * 0.14), mid + 16 * s, int(w * 0.30)), outline=(*ROSE_WARN, 255), width=4 * s)
    return over.resize((size, size), Image.Resampling.LANCZOS)


def render_user_stats_card_png(
    *,
    user_id: int,
    first_name: str,
    username: str | None,
    airdrops_hosted: int = 0,
    active_airdrops: int = 0,
    total_airdrop_entries: int = 0,
    winners_picked: int = 0,
    avatar_bytes: bytes | None = None,
    **_legacy_kwargs: object,
) -> bytes:
    """Renders the Host Stats Card PNG in the unified dark burgundy glassmorphic theme."""
    if Image is None:
        raise RuntimeError("Pillow is required to render stats cards")

    w, h = 1280, 568
    canvas = _new_burgundy_canvas(w, h)
    _draw_header(
        canvas,
        "Host",
        "Stats",
        None,
        "Quick Giveaways",
        show_logo=True,
        show_title=True,
        margin_x=49,
        top_y=39,
        logo_size=48,
    )

    _draw_rounded_card(canvas, (49, 113, 1231, 355), radius=30)
    display_name = _clean_text(first_name, f"User {user_id}")
    avatar = _make_circular_avatar(avatar_bytes, display_name, 168)
    canvas.alpha_composite(avatar, (87, 150))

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
    draw.text((294, 174), safe_name, font=name_font, fill=TEXT_PRIMARY)
    draw.text((294, 246), safe_handle, font=handle_font, fill=TEXT_MUTED)

    hosted_val = max(0, int(airdrops_hosted))
    hosted_str = f"{hosted_val:,}"
    tile_w = 304
    hero_box = _make_crimson_gradient((tile_w, 180), radius=32)
    hb_draw = ImageDraw.Draw(hero_box)
    lbl_font = _font(21, bold=True)
    val_size = 58 if len(hosted_str) <= 5 else (48 if len(hosted_str) <= 7 else 38)
    val_font = _font(val_size, bold=True)
    _draw_centered_text(hb_draw, tile_w / 2, 50, "Giveaways", lbl_font, TEXT_WHITE_SOFT)
    _draw_centered_text(hb_draw, tile_w / 2, 114, hosted_str, val_font, TEXT_WHITE)
    canvas.alpha_composite(hero_box, (1231 - 39 - tile_w, 144))

    gap = 20
    left = 49
    total_w = 1231 - left
    card_w = (total_w - gap * 2) // 3
    y1, y2 = 376, 531

    tiles = [
        (
            "Active Now",
            f"{max(0, int(active_airdrops)):,}",
            "live giveaways",
            _draw_gift_badge_icon(64),
        ),
        (
            "Total Entries",
            f"{max(0, int(total_airdrop_entries)):,}",
            "participants joined",
            _draw_star_badge(64),
        ),
        (
            "Winners Picked",
            f"{max(0, int(winners_picked)):,}",
            "verified draws",
            _draw_trophy_badge(64),
        ),
    ]

    stat_lbl_font = _font(20, bold=False)
    stat_num_font = _font(42, bold=True)
    stat_sub_font = _font(19, bold=False)

    for idx, (label, big_val, sub_txt, icon_img) in enumerate(tiles):
        cx1 = left + idx * (card_w + gap)
        cx2 = cx1 + card_w
        _draw_rounded_card(canvas, (cx1, y1, cx2, y2), radius=26)
        canvas.alpha_composite(icon_img, (cx1 + 26, y1 + 45))
        draw = ImageDraw.Draw(canvas)
        tx = cx1 + 106
        max_tw = (cx2 - 22) - tx
        draw.text((tx, y1 + 30), label, font=stat_lbl_font, fill=TEXT_MUTED)
        draw.text((tx, y1 + 58), _fit_text(draw, big_val, stat_num_font, max_tw), font=stat_num_font, fill=TEXT_PRIMARY)
        draw.text((tx, y1 + 108), _fit_text(draw, sub_txt, stat_sub_font, max_tw), font=stat_sub_font, fill=TEXT_MUTED)

    out = io.BytesIO()
    canvas.convert("RGB").save(out, format="PNG", optimize=True)
    return out.getvalue()


def _draw_check_badge(size: int = 64, *, ready: bool = True) -> Image.Image:
    s = 2
    sw = size * s
    over = Image.new("RGBA", (sw, sw), (0, 0, 0, 0))
    d = ImageDraw.Draw(over)
    bg = (*EMERALD, 46) if ready else (*CRIMSON_TOP, 52)
    fg = (*EMERALD, 255) if ready else (*ROSE_WARN, 255)
    d.rounded_rectangle((0, 0, sw - 1, sw - 1), radius=18 * s, fill=bg)
    if ready:
        # Clean anti-aliased checkmark
        pts = [
            (sw * 0.28, sw * 0.52),
            (sw * 0.44, sw * 0.67),
            (sw * 0.73, sw * 0.34),
        ]
        d.line(pts, fill=fg, width=max(5, int(6 * s)), joint="curve")
    else:
        # Minimal exclamation / lock dot bar
        cx = sw / 2
        d.line([(cx, sw * 0.28), (cx, sw * 0.54)], fill=fg, width=max(5, int(6 * s)))
        r = max(3, int(3.8 * s))
        d.ellipse((cx - r, sw * 0.65 - r, cx + r, sw * 0.65 + r), fill=fg)
    return over.resize((size, size), Image.Resampling.LANCZOS)


def _draw_progress_ring(
    diameter: int,
    percent: int,
    *,
    is_eligible: bool = False,
    remaining: int = 0,
    sub_label_override: str | None = None,
) -> Image.Image:
    """Draws an anti-aliased circular percentage ring with generous inner padding."""
    scale = 3
    sd = diameter * scale
    layer = Image.new("RGBA", (sd, sd), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    stroke = max(10, int(diameter * 0.085)) * scale
    pad = stroke // 2 + 4 * scale
    bbox = (pad, pad, sd - pad, sd - pad)

    d.arc(bbox, start=0, end=360, fill=(255, 255, 255, 26), width=stroke)

    pct = max(0, min(100, int(percent)))
    draw_pct = pct if is_eligible else min(pct, 99)
    if draw_pct > 0:
        end_angle = -90 + (360.0 * draw_pct / 100.0)
        color = (*EMERALD, 255) if is_eligible else (*CRIMSON_TOP, 255)
        d.arc(bbox, start=-90, end=end_angle, fill=color, width=stroke)

    ring = layer.resize((diameter, diameter), Image.Resampling.LANCZOS)
    rd = ImageDraw.Draw(ring)
    pct_txt = f"{pct}%"
    inner_space = diameter - (stroke // scale) * 2 - 22
    pct_size = int(diameter * (0.205 if len(pct_txt) >= 4 else 0.24))
    pct_font = _font(max(22, pct_size), bold=True)
    # Guarantee the percentage text always fits comfortably inside the ring
    while pct_size > 18:
        bb = rd.textbbox((0, 0), pct_txt, font=pct_font)
        if (bb[2] - bb[0]) <= inner_space * 0.88:
            break
        pct_size -= 2
        pct_font = _font(pct_size, bold=True)

    sub_font = _font(max(13, int(diameter * 0.09)), bold=False)
    _draw_centered_text(
        rd,
        diameter / 2,
        diameter / 2 - int(diameter * 0.065),
        pct_txt,
        pct_font,
        TEXT_PRIMARY,
    )
    sub_label = (
        sub_label_override
        if sub_label_override is not None
        else ("Eligible" if is_eligible else (f"{remaining} left" if remaining > 0 else "Progress"))
    )
    _draw_centered_text(
        rd,
        diameter / 2,
        diameter / 2 + int(diameter * 0.145),
        _fit_text(rd, sub_label, sub_font, inner_space),
        sub_font,
        EMERALD if is_eligible else TEXT_MUTED,
    )
    return ring


def render_eligibility_card_png(
    *,
    user_id: int,
    first_name: str,
    username: str | None,
    group_title: str,
    group_username: str | None,
    prize_label: str,
    messages_completed: int,
    messages_required: int,
    joined_required: int = 0,
    total_required: int = 0,
    channel_bonus: int = 0,
    msg_bonus: int = 0,
    invite_bonus: int = 0,
    avatar_bytes: bytes | None = None,
    bot_username: str | None = None,
) -> bytes:
    """Renders the dark burgundy /eligibility PNG card matching Member Rank & Host Stats."""
    if Image is None:
        raise RuntimeError("Pillow is required to render eligibility cards")

    req = max(0, int(messages_required))
    done = max(0, int(messages_completed))
    remaining = max(0, req - done)
    tot_req_ch = max(0, int(total_required))
    joined_ch = max(0, min(tot_req_ch, int(joined_required))) if tot_req_ch > 0 else 0
    channels_ok = tot_req_ch == 0 or joined_ch >= tot_req_ch
    missing_ch = max(0, tot_req_ch - joined_ch)
    is_eligible = channels_ok and remaining == 0

    if is_eligible:
        pct = 100
        ring_sub = "Eligible"
    elif req == 0 and tot_req_ch > 0:
        pct = int(round((joined_ch / tot_req_ch) * 100))
        ring_sub = f"{missing_ch} ch left"
    elif req > 0 and tot_req_ch == 0:
        pct = min(99, int(round((done / req) * 100)))
        ring_sub = f"{remaining} left"
    elif req > 0 and tot_req_ch > 0:
        ch_ratio = joined_ch / tot_req_ch
        msg_ratio = min(1.0, done / req)
        pct = min(99, int(round(((ch_ratio + msg_ratio) / 2.0) * 100)))
        ring_sub = f"{remaining} left" if remaining > 0 else f"{missing_ch} ch left"
    else:
        pct = 100
        ring_sub = "Eligible"

    ch_b = max(0, int(channel_bonus))
    msg_b = max(0, int(msg_bonus))
    inv_b = max(0, int(invite_bonus))
    total_b = ch_b + msg_b + inv_b

    w, h = 1280, 568
    canvas = _new_burgundy_canvas(w, h)
    _draw_header(
        canvas,
        "Giveaway",
        "Eligibility",
        group_username,
        _clean_text(group_title, "Giveaway"),
        show_logo=True,
        show_title=True,
        margin_x=49,
        top_y=39,
        logo_size=48,
    )

    # Top hero glass card (borderless dark burgundy)
    _draw_rounded_card(canvas, (49, 113, 1231, 355), radius=30)

    display_name = _clean_text(first_name, f"User {user_id}")
    ring_col = (*EMERALD, 190) if is_eligible else (*CRIMSON_TOP, 185)
    avatar = _draw_ringed_avatar(avatar_bytes, display_name, 146, ring_col, ring_width=4)
    canvas.alpha_composite(avatar, (84, 155))

    draw = ImageDraw.Draw(canvas)
    name_font = _font(44, bold=True)
    sub_font = _font(23, bold=False)
    badge_font = _font(21, bold=True)

    handle_part = (
        f"@{username.strip().lstrip('@')}"
        if username and username.strip()
        else display_name
    )
    prize_clean = _clean_text(prize_label, "Giveaway")
    bot_label = (
        f"@{bot_username.strip().lstrip('@')}"
        if bot_username and bot_username.strip()
        else "Quick Giveaways"
    )

    tx = 268
    max_info_w = 640
    draw.text(
        (tx, 162),
        _fit_text(draw, handle_part, name_font, max_info_w),
        font=name_font,
        fill=TEXT_PRIMARY,
    )
    draw.text(
        (tx, 222),
        _fit_text(draw, f"Prize: {prize_clean}  ·  {bot_label}", sub_font, max_info_w),
        font=sub_font,
        fill=TEXT_MUTED,
    )

    if is_eligible:
        status_txt = "Eligible to enter this giveaway"
        status_fg = EMERALD
        badge_bg = (*EMERALD, 36)
    elif not channels_ok and remaining > 0:
        ch_word = "channel" if missing_ch == 1 else "channels"
        m_word = "msg" if remaining == 1 else "msgs"
        status_txt = f"Join {missing_ch} {ch_word} & send {remaining:,} more {m_word}"
        status_fg = ROSE_WARN
        badge_bg = (*CRIMSON_TOP, 44)
    elif not channels_ok:
        ch_word = "channel" if missing_ch == 1 else "channels"
        status_txt = f"Join {missing_ch} required {ch_word} to qualify"
        status_fg = ROSE_WARN
        badge_bg = (*CRIMSON_TOP, 44)
    else:
        m_word = "message" if remaining == 1 else "messages"
        status_txt = f"{remaining:,} more {m_word} needed to qualify"
        status_fg = ROSE_WARN
        badge_bg = (*CRIMSON_TOP, 44)

    status_fit = _fit_text(draw, status_txt, badge_font, max_info_w - 48)
    sbb = draw.textbbox((0, 0), status_fit, font=badge_font)
    badge_w = (sbb[2] - sbb[0]) + 46
    badge_h = 44
    badge_y = 270
    overlay = Image.new("RGBA", (badge_w, badge_h), (0, 0, 0, 0))
    od = ImageDraw.Draw(overlay)
    od.rounded_rectangle((0, 0, badge_w - 1, badge_h - 1), radius=22, fill=badge_bg)
    od.ellipse((16, 16, 28, 28), fill=(*status_fg, 255))
    canvas.alpha_composite(overlay, (tx, badge_y))
    draw = ImageDraw.Draw(canvas)
    draw.text(
        (tx + 36, badge_y + (badge_h - (sbb[3] - sbb[1])) // 2 - sbb[1]),
        status_fit,
        font=badge_font,
        fill=status_fg,
    )

    ring_size = 186
    ring = _draw_progress_ring(
        ring_size,
        pct,
        is_eligible=is_eligible,
        remaining=remaining,
        sub_label_override=ring_sub,
    )
    canvas.alpha_composite(ring, (1231 - 54 - ring_size, 113 + (242 - ring_size) // 2))

    # Bottom 3 stat tiles (matches Host Stats & Member Rank cards)
    gap = 20
    left = 49
    total_w = 1231 - left
    card_w = (total_w - gap * 2) // 3
    y1, y2 = 376, 531

    if req > 0:
        msg_val = f"{done:,}" if done >= req else f"{done:,}/{req:,}"
        msg_sub = "requirement met" if done >= req else f"{remaining:,} more needed"
    else:
        msg_val = f"{done:,}"
        msg_sub = "no message gate"

    if tot_req_ch > 0:
        ch_val = f"{joined_ch}/{tot_req_ch}"
        ch_sub = "all channels joined" if channels_ok else f"{missing_ch} left to join"
    else:
        ch_val = "Open"
        ch_sub = "no channel gate"

    bonus_sub = f"msg +{msg_b} · ch +{ch_b} · inv +{inv_b}"
    tiles = [
        ("Messages", msg_val, msg_sub, _draw_chat_bubble_icon(64)),
        ("Channels", ch_val, ch_sub, _draw_check_badge(64, ready=channels_ok)),
        ("Bonus Entries", f"+{total_b}", bonus_sub, _draw_star_badge(64)),
    ]

    stat_lbl_font = _font(20, bold=False)
    stat_num_font = _font(42, bold=True)
    stat_sub_font = _font(18, bold=False)

    for idx, (label, big_val, sub_txt, icon_img) in enumerate(tiles):
        cx1 = left + idx * (card_w + gap)
        cx2 = cx1 + card_w
        _draw_rounded_card(canvas, (cx1, y1, cx2, y2), radius=26)
        canvas.alpha_composite(icon_img, (cx1 + 26, y1 + 45))
        draw = ImageDraw.Draw(canvas)
        itx = cx1 + 106
        max_tw = (cx2 - 22) - itx
        draw.text((itx, y1 + 28), label, font=stat_lbl_font, fill=TEXT_MUTED)
        draw.text(
            (itx, y1 + 56),
            _fit_text(draw, big_val, stat_num_font, max_tw),
            font=stat_num_font,
            fill=TEXT_PRIMARY,
        )
        draw.text(
            (itx, y1 + 108),
            _fit_text(draw, sub_txt, stat_sub_font, max_tw),
            font=stat_sub_font,
            fill=TEXT_MUTED,
        )

    out = io.BytesIO()
    canvas.convert("RGB").save(out, format="PNG", optimize=True)
    return out.getvalue()


def render_no_active_giveaway_png(
    *,
    group_title: str | None = None,
    group_username: str | None = None,
    bot_username: str | None = None,
) -> bytes:
    """Renders dark burgundy glass PNG card when no active giveaways are linked/running."""
    if Image is None:
        raise RuntimeError("Pillow is required to render eligibility cards")

    w, h = 1280, 640
    canvas = _new_burgundy_canvas(w, h)
    _draw_rounded_card(canvas, (52, 52, w - 52, h - 52), radius=34)

    # Soft crimson circular halo behind the centered bot logo
    logo_size = 128
    logo_x = (w - logo_size) // 2
    logo_y = 132
    ring = Image.new("RGBA", (logo_size + 28, logo_size + 28), (0, 0, 0, 0))
    rd = ImageDraw.Draw(ring)
    rd.ellipse(
        (0, 0, logo_size + 27, logo_size + 27),
        fill=(255, 255, 255, 18),
    )
    canvas.alpha_composite(ring, (logo_x - 14, logo_y - 14))
    logo_img = _build_bot_logo_icon(logo_size)
    canvas.alpha_composite(logo_img, (logo_x, logo_y))

    draw = ImageDraw.Draw(canvas)
    title_font = _font(44, bold=True)
    sub_font = _font(26, bold=False)

    msg = "No active GIVEAWAYS going on right now"
    _draw_centered_text(
        draw,
        w / 2,
        356,
        _fit_text(draw, msg, title_font, w - 160),
        title_font,
        TEXT_PRIMARY,
    )

    chat_label = (
        f"@{group_username.strip().lstrip('@')}"
        if group_username and group_username.strip()
        else _clean_text(group_title, "")
    )
    bot_label = (
        f"@{bot_username.strip().lstrip('@')}"
        if bot_username and bot_username.strip()
        else "Quick Giveaways"
    )
    sub_txt = f"{chat_label}  ·  {bot_label}" if chat_label else bot_label
    _draw_centered_text(
        draw,
        w / 2,
        416,
        _fit_text(draw, sub_txt, sub_font, w - 180),
        sub_font,
        TEXT_MUTED,
    )

    out = io.BytesIO()
    canvas.convert("RGB").save(out, format="PNG", optimize=True)
    return out.getvalue()
