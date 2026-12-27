from __future__ import annotations

import html


class WelcomeService:
    def render_template(
        self,
        template: str,
        username: str | None,
        first_name: str,
        user_id: int,
        group_name: str,
    ) -> str:
        display_handle = (
            f"@{html.escape(username)}"
            if username
            else f'<a href="tg://user?id={user_id}">{html.escape(first_name)}</a>'
        )
        safe_group = html.escape(group_name)
        safe_first = html.escape(first_name)
        return (
            template.replace("{username}", display_handle)
            .replace("{first_name}", safe_first)
            .replace("{group_name}", safe_group)
            .replace("{user_id}", str(user_id))
        )
