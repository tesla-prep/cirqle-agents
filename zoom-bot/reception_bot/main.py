from __future__ import annotations

import asyncio
import html
import logging
import sqlite3

from telegram import (
    BotCommand,
    CopyTextButton,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    LinkPreviewOptions,
    Update,
)
from telegram.constants import ChatType, ParseMode
from telegram.error import BadRequest
from telegram.ext import (
    Application,
    ApplicationBuilder,
    CallbackQueryHandler,
    CommandHandler,
    ContextTypes,
)

from .config import Settings
from .storage import BookingStore
from .zoom_client import ZoomAPIError, ZoomClient

LOGGER = logging.getLogger(__name__)


def _services(
    context: ContextTypes.DEFAULT_TYPE,
) -> tuple[Settings, ZoomClient, BookingStore, asyncio.Lock]:
    data = context.application.bot_data
    return data["settings"], data["zoom"], data["store"], data["creation_lock"]


async def _authorized(update: Update, settings: Settings) -> bool:
    user = update.effective_user
    chat = update.effective_chat
    allowed = bool(
        user
        and chat
        and chat.type == ChatType.PRIVATE
        and user.id in (settings.allowed_user_ids | settings.host_user_ids)
    )
    if allowed:
        return True

    text = "Access denied. Send /id to the administrator to request access."
    if update.callback_query:
        await update.callback_query.answer(text, show_alert=True)
    elif update.effective_message:
        await update.effective_message.reply_text(text)
    return False


def _main_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        [[InlineKeyboardButton("Create a new Zoom link", callback_data="create")]]
    )


async def _show_main_menu(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    settings, _, _, _ = _services(context)
    if not await _authorized(update, settings):
        return

    text = "Create a unique Zoom link."
    previous_message_id = context.user_data.get("menu_message_id")
    chat = update.effective_chat
    if previous_message_id and chat:
        try:
            await context.bot.edit_message_text(
                chat_id=chat.id,
                message_id=previous_message_id,
                text=text,
                reply_markup=_main_keyboard(),
            )
            return
        except BadRequest as exc:
            if "message is not modified" in str(exc).lower():
                return
            context.user_data.pop("menu_message_id", None)

    message = await update.effective_message.reply_text(text, reply_markup=_main_keyboard())
    context.user_data["menu_message_id"] = message.message_id


async def start(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    await _show_main_menu(update, context)


async def menu(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    await _show_main_menu(update, context)


async def create_command(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    settings, zoom, store, creation_lock = _services(context)
    if not await _authorized(update, settings):
        return
    await _create_link(
        update.effective_message,
        update.effective_user,
        settings,
        zoom,
        store,
        creation_lock,
    )


async def show_id(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    if update.effective_chat and update.effective_chat.type != ChatType.PRIVATE:
        await update.effective_message.reply_text("This command only works in a private chat.")
        return
    user = update.effective_user
    if user:
        await update.effective_message.reply_text(f"Your Telegram ID: {user.id}")


async def callbacks(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    query = update.callback_query
    if not query:
        return

    settings, zoom, store, creation_lock = _services(context)
    if not await _authorized(update, settings):
        return

    data = query.data or ""
    user = update.effective_user
    if data.startswith("host:"):
        meeting_id = data.split(":", 1)[1]
        if not user or user.id not in settings.host_user_ids:
            await query.answer(
                "Host access is not enabled for your Telegram account.",
                show_alert=True,
            )
            return
        if not store.is_owner(meeting_id, user.id):
            await query.answer(
                "Only the person who created this link can start the meeting as host.",
                show_alert=True,
            )
            return
        await query.answer()
        await _send_host_link(query, zoom, meeting_id)
        return

    await query.answer()
    if data in {"create", "create_another"}:
        await _create_link(
            query.message,
            user,
            settings,
            zoom,
            store,
            creation_lock,
        )


async def _create_link(
    message,
    user,
    settings: Settings,
    zoom: ZoomClient,
    store: BookingStore,
    creation_lock: asyncio.Lock,
) -> None:
    if not user:
        return

    status = await message.reply_text("Creating your Zoom link…")
    try:
        async with creation_lock:
            meeting = await zoom.create_permanent_meeting(
                topic=settings.meeting_topic
            )
            store.set_owner(meeting.meeting_id, user.id, user.full_name)
    except (ZoomAPIError, OSError, sqlite3.Error) as exc:
        LOGGER.warning("Could not create meeting: %s", exc)
        await status.edit_text("Could not create the Zoom link. Please try again later.")
        return

    safe_topic = html.escape(meeting.topic)
    safe_url = html.escape(meeting.join_url, quote=True)
    can_host = user.id in settings.host_user_ids
    text = (
        "────────────\n\n"
        f"<b>{safe_topic}</b>\n"
        f"Meeting ID: <code>{html.escape(meeting.meeting_id)}</code>\n\n"
        f"<b>Zoom link:</b>\n{safe_url}\n\n"
        "────────────"
    )
    buttons = [
        [
            InlineKeyboardButton(
                "Copy meeting link",
                copy_text=CopyTextButton(meeting.join_url),
            )
        ]
    ]
    if can_host:
        buttons.append(
            [InlineKeyboardButton("Start as host", callback_data=f"host:{meeting.meeting_id}")]
        )
    keyboard = InlineKeyboardMarkup(buttons)
    await status.edit_text(
        text,
        parse_mode=ParseMode.HTML,
        link_preview_options=LinkPreviewOptions(is_disabled=True),
        reply_markup=keyboard,
    )


async def _send_host_link(query, zoom: ZoomClient, meeting_id: str) -> None:
    try:
        meeting = await zoom.get_meeting(meeting_id)
    except ZoomAPIError as exc:
        LOGGER.warning("Could not retrieve host link: %s", exc)
        await query.message.reply_text("Could not retrieve the host link. Please try again later.")
        return

    if not meeting.start_url:
        await query.message.reply_text("Zoom did not return a host link.")
        return
    await query.message.reply_text(
        "Your private host link is ready. Do not forward it to anyone.",
        reply_markup=InlineKeyboardMarkup(
            [[InlineKeyboardButton("Start meeting as host", url=meeting.start_url)]]
        ),
    )


async def on_error(update: object, context: ContextTypes.DEFAULT_TYPE) -> None:
    LOGGER.exception("Unhandled bot error", exc_info=context.error)


async def _shutdown(application: Application) -> None:
    zoom: ZoomClient = application.bot_data["zoom"]
    store: BookingStore = application.bot_data["store"]
    await zoom.close()
    store.close()


async def _post_init(application: Application) -> None:
    await application.bot.set_my_commands(
        [
            BotCommand("start", "Open the Zoom link generator"),
            BotCommand("create", "Create a new Zoom link"),
            BotCommand("id", "Show your Telegram ID"),
        ]
    )
    await application.bot.set_my_short_description(
        "Create secure, reusable Zoom meeting links."
    )
    await application.bot.set_my_description(
        "Create a reusable Zoom meeting link in one tap. "
        "Host access is available only to approved Telegram accounts."
    )


def build_application(settings: Settings) -> Application:
    application = (
        ApplicationBuilder()
        .token(settings.telegram_bot_token)
        .post_init(_post_init)
        .post_shutdown(_shutdown)
        .build()
    )
    application.bot_data.update(
        {
            "settings": settings,
            "zoom": ZoomClient(settings),
            "store": BookingStore(settings.database_path),
            "creation_lock": asyncio.Lock(),
        }
    )
    application.add_handler(CommandHandler("start", start))
    application.add_handler(CommandHandler("create", create_command))
    application.add_handler(CommandHandler("menu", menu))
    application.add_handler(CommandHandler("id", show_id))
    application.add_handler(CallbackQueryHandler(callbacks))
    application.add_error_handler(on_error)
    return application


def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    logging.getLogger("httpx").setLevel(logging.WARNING)
    logging.getLogger("httpcore").setLevel(logging.WARNING)
    settings = Settings.from_env()
    build_application(settings).run_polling(allowed_updates=Update.ALL_TYPES)


if __name__ == "__main__":
    main()
