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
5. Wait Before Next Action → 1 секунда.
6. Launch Application → WhatsApp, режим Force new.
7. Wait → 2 секунды.
8. UI Interaction → Click на вкладку «Вы» внизу экрана.
9. UI Interaction → Click на «Связанные устройства».
10. Wait → 2 секунды.
11. UI Interaction → Click на «Привязка устройства».
12. Wait → 3 секунды.
13. UI Interaction → Click на «Связать по номеру телефона» внизу экрана с камерой.
14. Wait → 2 секунды.
15. Fill Clipboard → `{lv=code}`.
16. UI Interaction → Click по координатам на иконку буфера обмена в верхней
    строке клавиатуры Samsung.
17. Wait → 1 секунда.
18. UI Interaction → Click по координатам на первую, самую свежую, плитку буфера.
19. End If.

Кнопки в шагах 8–13 выбирайте через **Identify in app**: MacroDroid откроет
WhatsApp, и вы нажмёте на нужный элемент. Если так не получается, задайте
координаты.

Координаты для шагов 16 и 18 снимите на этом телефоне: Developer options →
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
