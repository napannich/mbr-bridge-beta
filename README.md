<p align="center"><img src="docs/banner.jpg" alt="MBR Bridge" width="640"></p>

<h1 align="center">MBR Bridge</h1>
<p align="center"><b>Трекинг FB рекламы, которая ведёт в Telegram бота.</b><br>Клик → бот → рег → деп, и всё это возвращается в Facebook как события. Без сервера, без Кейтаро, бесплатно.</p>

<p align="center">
  <a href="https://napannich.github.io/mbr-bridge-beta/?p=demo">Лендинг (демо)</a> ·
  <a href="https://t.me/mbr_bridge_bot">Бот @mbr_bridge_bot</a> ·
  <a href="#новый-бренд-за-15-минут">Новый бренд за 15 минут</a>
</p>

---

## Зачем

Когда FB реклама ведёт в Telegram, пиксель теряет человека на входе в бота. FB не знает, кто зарегался и кто задепал, и оптимизируется на клики. MBR Bridge склеивает клик с человеком в боте и отдаёт в FB реги и депы с суммой. Алгоритм учится на тех, кто платит.

## Как это работает

```mermaid
flowchart LR
    A[FB реклама] -->|fbclid, utm| B[Лендинг<br/>GitHub Pages]
    B -->|клик: fbc, fbp, IP, браузер| S[(Google Sheets)]
    B -->|t.me/bot?start=id клика| C[Telegram бот]
    C -->|кнопка оффера<br/>sub = id клика| D[Партнёрка / казино]
    C -->|Lead| F[FB Conversions API]
    D -->|постбэк reg / dep| G[Apps Script]
    G --> S
    G -->|CompleteRegistration<br/>Purchase + сумма| F
```

1. Человек жмёт рекламу и попадает на лендинг. Мы сохраняем клик: fbclid, cookie пикселя, IP, браузер, кампанию.
2. Жмёт «Open in Telegram». Бот получает id клика и отвечает баннером с кнопкой оффера, в ссылке его сабка. В FB уходит Lead.
3. Регается и депает у партнёра. Партнёрка шлёт постбэк, в FB уходят CompleteRegistration и Purchase с суммой.

## Что умеет

| | |
|---|---|
| **Склейка** | fbc, fbp, IP, браузер и хеш Telegram id в каждом событии, чтобы FB узнавал человека |
| **Первый клик** | если человек пришёл с двух реклам, засчитывается первая |
| **Без дублей** | повторный постбэк и повторное сообщение от Telegram не считаются дважды |
| **Мультибренд** | у каждого бренда свой бот, пиксель, оффер, тексты, цвет и лого |
| **Статистика в боте** | `/stats`, `/today`, `/link`, `/help` только для админов |
| **Дашборд** | Google таблица: сводка, конверсии по шагам, таблица по кампаниям, график |
| **Безопасность** | токены лежат отдельно от конфига, постбэки и вебхук закрыты секретами |

## Из чего собрано

- `docs/` лендинг на GitHub Pages: `index.html`, `config.js` с брендами, баннер и лого
- `apps-script/` бэкенд на Google Apps Script: принимает клики, сообщения бота и постбэки, шлёт события в FB
- Google Sheets база: `Dashboard`, `Как пользоваться`, `clicks`, `starts`, `conversions`, `funnel`, `log`
- `test/` эмулятор Google и проверки: 17 сценариев бэкенда и 8 проверок лендинга в браузере телефона

## Новый бренд за 15 минут

1. **BotFather** → `/newbot`: имя, ава, описание.
2. **Apps Script → Настройки проекта → CONFIG**: добавить блок бренда в `products` (пример ниже).
3. Там же два свойства: `TOKEN_<бренд>` = токен бота, `CAPI_<бренд>` = токен Conversions API из Events Manager.
4. **GitHub → `docs/config.js`**: блок бренда для лендинга (бот, пиксель, тексты, цвет, лого, язык).
5. **Apps Script** → запустить `setWebhooks`, потом `checkWebhooks`.
6. **В боте `/link`**: ссылку ставим в рекламу, постбэки отдаём в партнёрку. Бренд в работе.

## Команды в боте

| Команда | Что показывает |
|---|---|
| `/stats` | воронка за всё время: клики, кнопка, старт бота, реги, депы, сумма и конверсии по шагам |
| `/today` | то же за сегодня |
| `/link` | готовая ссылка для FB с макросами кампании и постбэки для партнёрки |
| `/help` | список команд |

Обычные пользователи этих команд не видят: бот на них молчит.

## Постбэки в партнёрке

```
<URL скрипта>?r=pb&secret=<postback_secret>&sub_id={сабка}&event=reg
<URL скрипта>?r=pb&secret=<postback_secret>&sub_id={сабка}&event=dep&amount={сумма}&currency={валюта}&tx={id транзакции}
```

Готовые ссылки с нужным URL и секретом бот присылает по `/link`.

## CONFIG (Script properties)

```json
{
  "postback_secret": "длинная-случайная-строка",
  "admin_ids": ["telegram id админов"],
  "web_app_url": "https://script.google.com/macros/s/.../exec",
  "graph_version": "v21.0",
  "products": {
    "demo": {
      "bot_username": "mbr_bridge_bot",
      "webhook_secret": "другая-случайная-строка",
      "pixel_id": "",
      "test_event_code": "",
      "offer_url": "https://partner.example/click?sub1={click_id}",
      "landing_url": "https://napannich.github.io/mbr-bridge-beta/?p=demo",
      "texts": {
        "bot_photo": "https://napannich.github.io/mbr-bridge-beta/banner.jpg",
        "bot_welcome": "<b>Your welcome bonus is ready</b>\n\nTap the button below, sign up and make your first deposit to activate it.",
        "bot_button": "Get my bonus",
        "bot_remind": "Your bonus is still waiting for you, tap the button to claim it."
      }
    }
  }
}
```

Токены в JSON не пишем: `TOKEN_<бренд>` и `CAPI_<бренд>` отдельными свойствами.

## Запуск с нуля

1. Создать Google Sheet, открыть Extensions → Apps Script, вставить `apps-script/Code.gs`.
2. В настройках проекта добавить `CONFIG` и `TOKEN_<бренд>`.
3. Запустить `setup`: создаст листы и обновление воронки раз в 15 минут.
4. Deploy → New deployment → Web app. Execute as: Me, Who has access: Anyone. URL `.../exec` вписать в `web_app_url` и в `docs/config.js`.
5. Запустить `setWebhooks`, потом `checkWebhooks`.
6. GitHub → Settings → Pages → `main` / `/docs`.

После правки кода: Deploy → Manage deployments → Edit → New version. URL остаётся тем же.

## Тесты

```bash
node test/run.js                 # бэкенд в эмуляторе Google: 17 сценариев
node test/landing.test.js        # лендинг в браузере телефона: 8 проверок
```

## Лимиты беты

Google Apps Script бесплатно даёт около 20 тысяч исходящих запросов в день и порядка 30 одновременных вызовов. Бот отвечает за 2–4 секунды. Для теста на нескольких группах объявлений хватает с запасом. Когда пойдёт объём, переезжаем на свой сервер за $5–10 в месяц, логика та же.

Кто открыл бота и не нажал Start, не учитывается. IP в Apps Script не виден, поэтому лендинг узнаёт его сам через ipify (выключается в `config.js`).
