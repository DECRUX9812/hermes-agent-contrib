"""Group-room `@user` tags become real Discord pings for the sole operator.

Bots are prompted to address the human as `@user` (or `@you`); typed as plain
text Discord renders it verbatim — no hyperlink, no notification. Outbound
formatting rewrites those tokens to `<@id>` when the adapter's allowlist
names exactly one user, and never inside code spans.
"""

from plugins.platforms.discord.adapter import rewrite_room_user_mention


def test_rewrites_user_and_you_tags():
    assert rewrite_room_user_mention("@user, your call please", "123") == "<@123>, your call please"
    assert rewrite_room_user_mention("ping @you when it lands", "123") == "ping <@123> when it lands"
    assert rewrite_room_user_mention("@USER upper case tag", "123") == "<@123> upper case tag"


def test_leaves_code_spans_literal():
    fenced = "use `@user` in rooms\n```\n@user in a fence\n```\nbut @you outside"
    assert rewrite_room_user_mention(fenced, "123") == (
        "use `@user` in rooms\n```\n@user in a fence\n```\nbut <@123> outside"
    )


def test_no_rewrite_without_a_user_id():
    assert rewrite_room_user_mention("@user please", None) == "@user please"
    assert rewrite_room_user_mention("@user please", "") == "@user please"
    assert rewrite_room_user_mention("", "123") == ""


def test_longer_handles_and_emails_untouched():
    assert rewrite_room_user_mention("mail ops@user.example or @username", "123") == (
        "mail ops@user.example or @username"
    )
