# Телефон для автоматического переподключения WhatsApp

WhatsApp иногда отвязывает мессенджер CIRQLE от аккаунта: например, если телефон
долго был без интернета или кто-то нажал «Выйти» в «Связанных устройствах».
Тогда сервер сам запрашивает новый код привязки, а телефон с этим номером
вводит его в WhatsApp. Делает это приложение MacroDroid, людям ничего нажимать
не нужно. Проверено на Samsung Galaxy S23 с Android 16 и клавиатурой Samsung.

## Телефон

- Это телефон, на котором установлен WhatsApp с нужным номером.
- Он всегда на зарядке и в Wi-Fi.
- Блокировка экрана выключена: Settings → Lock screen → Screen lock type → None.
  MacroDroid умеет включить экран, но не может ввести PIN или отпечаток.
  Поэтому телефон должен лежать в надёжном месте.
- В WhatsApp нет passkey: Настройки → Аккаунт → Passkeys. Иначе WhatsApp
  попросит его при привязке.
- Для MacroDroid выключена оптимизация батареи: Settings → Apps → MacroDroid →
  Battery → Unrestricted.

## Ссылка для телефона

В Directory откройте раздел WhatsApp и у нужного аккаунта нажмите «Ссылка для
телефона». Ссылка постоянная и подходит только для этого аккаунта. Не
пересылайте её посторонним.

## Макрос MacroDroid

Установите MacroDroid из Google Play и разрешите ему Accessibility, когда он
попросит. Создайте макрос «WA relink».

**Trigger:** Regular Interval, 1 минута.

**Local variable:** `code`, тип String.

**Actions:**

1. Set Variable → `code` → пустое значение.
2. HTTP Request:
   - GET, адрес — ссылка для телефона;
   - включить «Block next actions until complete»;
   - Timeout 30, Max total duration 60;
   - Save response → «Save HTTP response in string variable» → `code`.
3. If → `code` `=` `[A-Z0-9]{8}`, с включённым «Enable regular expression
   matching».
4. Screen On.
5. Wait Before Next Action → 2 секунды.
6. Launch Application → WhatsApp, режим Force new.
7. Wait → 4 секунды.
8. UI Interaction → Click на вкладку «Вы» внизу экрана.
9. Wait → 2 секунды.
10. UI Interaction → Click на «Связанные устройства».
11. Wait → 2 секунды.
12. UI Interaction → Click на «Привязка устройства».
13. Wait → 3 секунды.
14. UI Interaction → Click на «Связать по номеру телефона» внизу экрана с камерой.
15. Wait → 2 секунды.
16. Fill Clipboard → `{lv=code}`.
17. UI Interaction → Click по координатам на иконку буфера обмена в верхней
    строке клавиатуры Samsung.
18. Wait → 1 секунда.
19. UI Interaction → Click по координатам на первую, самую свежую, плитку буфера.
20. End If.

Паузы не сокращайте. С выключенным экраном телефон просыпается и запускает
WhatsApp медленнее, и при паузах короче этих макрос нажимает раньше, чем
появилась кнопка, и уходит не на тот экран.

Кнопки в шагах 8–14 выбирайте через **Identify in app**: MacroDroid откроет
WhatsApp, и вы нажмёте на нужный элемент. Если так не получается, задайте
координаты.

Координаты для шагов 17 и 19 снимите на этом телефоне: Developer options →
Pointer location, затем нажмите на элемент и посмотрите X и Y вверху экрана.
На Galaxy S23 первая плитка буфера была примерно в точке X 185, Y 1580.

## Проверка

1. Подождите пару минут: макрос должен срабатывать раз в минуту и ничего не
   делать.
2. В WhatsApp: «Связанные устройства» → устройство «Chrome (Linux)» → «Выйти».
3. Положите телефон и выключите экран.
4. В течение 2–3 минут экран сам включится, WhatsApp откроется, и код
   введётся. В Directory аккаунт снова будет «подключён».

Если код не успели ввести, сервер повторит попытку через 5 минут, потом через
15, потом раз в час.

## Бан: Request review без человека

Если WhatsApp забанит номер, сервер перестаёт присылать коды и пишет в чат
мониторинга «Tesla - [Technical] AI Automation». С тремя макросами ниже телефон
сам нажмёт Request review, подождёт проверку сколько нужно (час, сутки) и сам
скажет серверу, что бан снят. После этого сервер один раз выдаёт код привязки, и
его, как обычно, вводит макрос «WA relink».

### Адреса

`<ссылка>` — та же «Ссылка для телефона», что в макросе «WA relink».

| Кто кого вызывает | Запрос | Тело | Ответ |
| --- | --- | --- | --- |
| телефон → сервер, один раз при настройке | POST `<ссылка>/review-webhook` | адрес Webhook-триггера из макроса «WA review», Content type `text/plain` | `ok`; 400 — это не адрес MacroDroid |
| сервер → телефон, при бане, один раз | GET адреса Webhook-триггера, без параметров | — | — |
| телефон → сервер, когда бан снят | POST `<ссылка>/unbanned` | пусто | `ok` — в течение минуты будет код; пусто — номер не забанен |

Адрес Webhook-триггера содержит ID устройства MacroDroid. Никуда, кроме
`<ссылка>/review-webhook`, его не отправляйте. Сервер принимает только адреса
`https://trigger.macrodroid.com/<ID устройства>/<имя>`. Переустановили MacroDroid —
ID сменился, зарегистрируйте адрес заново.

### Макрос «WA review»

**Trigger:** Webhook, имя `request-review`. Скопируйте адрес триггера (Copy URL).

**Actions:**

1. Screen On.
2. Wait → 2 секунды.
3. Launch Application → WhatsApp, режим Force new.
4. Wait → 4 секунды.
5. UI Interaction → Click по тексту «Request review».
6. Wait → 3 секунды.
7. Если появилась кнопка «Submit» (бывает с полем «Tell us more (optional)»):
   UI Interaction → Click по тексту «Submit».
8. Macro Enable/Disable → включить «WA review wait».

Экран бана бывает только при бане, поэтому кнопки здесь задаются текстом, а не
через Identify in app.

### Макрос «WA review wait»

Выключен, его включает «WA review».

**Trigger:** Regular Interval, 30 минут.

**Actions:** Screen On → Wait 2 секунды → Launch Application → WhatsApp, режим
Force new.

### Макрос «WA unbanned»

**Trigger:** Screen Content → текст «This account can now use WhatsApp», приложение
WhatsApp.

**Actions:**

1. HTTP Request: POST, адрес `<ссылка>/unbanned`, без тела, включить «Block next
   actions until complete».
2. Macro Enable/Disable → выключить «WA review wait».

### Регистрация вебхука

Один раз, после того как создан «WA review»: макрос без триггера с одним
действием HTTP Request — POST, адрес `<ссылка>/review-webhook`, Content type
`text/plain`, тело — адрес Webhook-триггера. Запустите его кнопкой Test и проверьте,
что ответ `ok`.

### После разбана

WhatsApp сначала просит заново подтвердить номер кодом из SMS. Пока номер не
подтверждён, код привязки не введётся. Сервер выдаёт один код на каждый вызов
`/unbanned` и сам больше не пытается. Если номер подтвердили позже, а в Directory
он так и не «подключён», запустите HTTP Request из «WA unbanned» ещё раз кнопкой Test.
