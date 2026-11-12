# Telegram-бот для Zoom Reception

Бот создаёт уникальные Zoom-встречи от имени лицензированного пользователя,
которого сотрудник выбирает кнопкой (`ZOOM_ACCOUNTS`, например Reception и
Academics), показывает свободные слоты и выдаёт разные ссылки участнику и
организатору.

## Что умеет MVP

- Работает только в личном чате и только для разрешённых Telegram ID.
- В `/start` и `/create` предлагает выбрать аккаунт Zoom; встреча создаётся на
  выбранном пользователе, в карточке ссылки есть строка `Account: …`.
- Показывает свободные даты и часы в заданном рабочем расписании.
- Учитывает все предстоящие встречи пользователя `reception`, включая созданные
  вручную вне бота.
- Повторно проверяет слот непосредственно перед созданием встречи.
- Создаёт встречу с уникальным идентификатором, кодом доступа и входом за пять
  минут до организатора.
- Выдаёт обычную ссылку участника.
- По отдельной кнопке получает свежую секретную ссылку организатора.

Расписание отражает занятость Zoom, но не учитывает события Google Calendar,
если для них не была создана Zoom-встреча.

## Что потребуется

### Telegram

1. Создать бота через `@BotFather` командой `/newbot`.
2. Получить токен.
3. После первого запуска написать боту `/id` и добавить полученный числовой ID
   в `ALLOWED_TELEGRAM_USER_IDS`.

### Zoom

1. Открыть Zoom App Marketplace под администратором.
2. Создать внутреннее приложение типа **Server-to-Server OAuth**.
3. Добавить минимальные разрешения:
   - `meeting:write:meeting:admin` — создание встреч;
   - `meeting:read:list_upcoming_meetings:admin` — чтение расписания;
   - `meeting:read:meeting:admin` — получение актуальной ссылки организатора.
4. Активировать приложение.
5. Сохранить `Account ID`, `Client ID` и `Client Secret` в Vault.

Приложение Server-to-Server OAuth предназначено для внутренних интеграций и
не требует входа пользователя при каждом запросе. Документация Zoom:
<https://developers.zoom.us/docs/internal-apps/create/>.

## Настройка на Ubuntu 24.04

На сервере нужны только Docker Engine и плагин Docker Compose. Python, `pip` и
виртуальное окружение на хост устанавливать не требуется: Python и все
зависимости находятся внутри образа.

В каталоге проекта создайте рабочий файл настроек:

```bash
cp .env.example .env
chmod 600 .env
nano .env
```

Заполнить секреты и расписание в `.env`. Файл `.env` не добавляется в Git.

Основные параметры:

| Переменная | Назначение |
|---|---|
| `ZOOM_ACCOUNTS` | Аккаунты для выбора: `Подпись=почта` через запятую, порядок — порядок кнопок |
| `WORKDAY_START`, `WORKDAY_END` | Рабочие часы |
| `WORKING_WEEKDAYS` | Дни недели, где понедельник — `0` |
| `SLOT_MINUTES` | Шаг отображаемых слотов |
| `MEETING_DURATION_MINUTES` | Продолжительность встречи |
| `BOOKING_HORIZON_DAYS` | Глубина расписания |
| `MEETING_BUFFER_MINUTES` | Перерыв до и после каждой встречи |

## Запуск через Docker Compose

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f reception-bot
```

Для выхода из просмотра журнала нажмите `Ctrl+C`: контейнер продолжит работать.

База владельцев встреч (кто может открыть ссылку организатора) лежит в `./data`
на хосте: compose монтирует её в `/app/data`, поэтому пересоздание контейнера
её не стирает.

### Первый переход на `./data`

В версиях без тома база жила внутри контейнера, и `up` с новым `compose.yaml`
создаёт контейнер с пустой `./data`. Перенести базу нужно один раз, до этого
`up`, из каталога бота:

```bash
docker compose exec reception-bot python -c "import sqlite3; print(sqlite3.connect('/app/data/reception-bot.sqlite3').execute('select count(*) from meeting_owners').fetchone()[0])"
docker compose stop reception-bot
mkdir -p data
docker cp "$(docker compose ps -aq reception-bot)":/app/data/. data/
sqlite3 data/reception-bot.sqlite3 'pragma integrity_check; select count(*) from meeting_owners;'
docker tag cirqle-zoom-bot-reception-bot cirqle-zoom-bot-reception-bot:before-accounts
```

- Остановка до копирования нужна, чтобы между копией и новым контейнером не
  появились новые встречи.
- Копируется вся папка: последние записи могут лежать в
  `reception-bot.sqlite3-wal`, и один основной файл без него их теряет.
- Проверка должна показать `ok` и то же число, что первая команда до остановки.
  Затем в `.env` заменить `ZOOM_RECEPTION_USER` на `ZOOM_ACCOUNTS` и выполнить
  `docker compose up -d --build --no-deps reception-bot`.
- Откат: вернуть прежний `.env`, `docker tag cirqle-zoom-bot-reception-bot:before-accounts cirqle-zoom-bot-reception-bot`
  и `docker compose up -d --no-build --no-deps --force-recreate reception-bot`:
  старый код читает ту же `./data`.

После изменения `.env` пересоздайте контейнер:

```bash
docker compose up -d --force-recreate
```

После обновления исходного кода пересоберите образ:

```bash
docker compose up -d --build
```

Остановка и последующий запуск:

```bash
docker compose stop
docker compose start
```

Запускайте только один экземпляр сервиса: локальная блокировка защищает от
двойного бронирования внутри одного процесса. Для нескольких экземпляров нужна
распределённая блокировка или отдельная база бронирований.

## Правила безопасности

- Не отправлять секретную ссылку организатора клиентам.
- Не записывать токены Zoom и Telegram в журнал.
- Выдавать доступ боту только по числовым Telegram ID.
- Хранить `.env` или его значения в Vault.
- При увольнении сотрудника удалить его Telegram ID из списка доступа.
- При компрометации секрета перевыпустить его в Zoom или BotFather.
