# MBR Bridge · beta без сервера

Трекинг для FB-трафика, который ведём в Telegram-бота. Работает бесплатно и без своего сервера:

- **лендинг** лежит на GitHub Pages (папка `docs/`);
- **бэкенд** работает в Google Apps Script (папка `apps-script/`): принимает клики, сообщения бота и постбэки, шлёт события в FB;
- **база** живёт в Google Sheets: листы `clicks`, `starts`, `conversions`, `funnel`, `log`.

```
FB объявление → лендинг (GitHub Pages, пиксель) ──клик──▶ Apps Script ─▶ Sheets
      │ кнопка                                                │
      ▼                                                       ├─ Lead → FB CAPI
t.me/<бот>?start=<id клика> ──webhook──▶ Apps Script ─────────┘
      │ кнопка «Get my bonus», в ссылке sub = id клика
      ▼
оффер (1xBet и т.д.) ──постбэк reg/dep──▶ Apps Script → CompleteRegistration / Purchase → FB CAPI
```

## Запуск за 20 минут

**1. Таблица и скрипт**
1. Создать Google Sheet «MBR Bridge beta».
2. Extensions → Apps Script. Вставить `apps-script/Code.gs`. В Project Settings включить показ `appsscript.json` и вставить наш.
3. Project Settings → Script properties → добавить `CONFIG` (пример ниже). Токены живут только здесь.
4. Выполнить функцию `setup`: создаст листы и обновление воронки раз в 15 минут. Google попросит доступ к таблице и внешним запросам, это нормально.
5. Deploy → New deployment → Web app. Execute as: Me, Who has access: Anyone. Скопировать URL `.../exec`.
6. Выполнить `setWebhooks`, затем `checkWebhooks`: у бота должен стоять вебхук без ошибок.

**2. Лендинг**
1. В `docs/config.js` вписать URL скрипта в `backend`, бота и пиксель продукта.
2. Залить репозиторий на GitHub, Settings → Pages → Deploy from branch → `main` / `/docs`. Лучше привязать свой домен.
3. Ссылка для рекламы: `https://<pages-домен>/?p=<продукт>&utm_campaign={{campaign.name}}&utm_content={{ad.name}}`.

**3. Постбэки в партнёрке**
```
<URL скрипта>?r=pb&secret=<postback_secret>&sub_id={сабка}&event=reg
<URL скрипта>?r=pb&secret=<postback_secret>&sub_id={сабка}&event=dep&amount={сумма}&currency={валюта}&tx={id транзакции}
```

## CONFIG (Script properties)

```json
{
  "postback_secret": "длинная-случайная-строка",
  "admin_ids": ["ваш telegram id"],
  "graph_version": "v21.0",
  "products": {
    "demo": {
      "bot_username": "mbr_bridge_bot",
      "bot_token": "ТОКЕН ИЗ BOTFATHER",
      "webhook_secret": "другая-случайная-строка",
      "pixel_id": "",
      "capi_token": "",
      "test_event_code": "",
      "offer_url": "https://partner.example/click?sub1={click_id}",
      "landing_url": "https://<pages-домен>/?p=demo",
      "texts": {
        "bot_welcome": "<b>Your welcome bonus is ready</b>\n\nTap the button below, sign up and make your first deposit to activate it.",
        "bot_button": "Get my bonus",
        "bot_remind": "Your bonus is still waiting for you, tap the button to claim it."
      }
    }
  }
}
```

Новый продукт: новый бот в BotFather, блок в `products` в CONFIG, блок в `docs/config.js`, `setWebhooks`. Перевыкладывать скрипт не нужно.

## Тесты

```bash
node test/run.js                 # бэкенд в эмуляторе Google: 14 сценариев
node test/landing.test.js        # лендинг в браузере телефона: 8 проверок
```

## Лимиты беты

Google Apps Script бесплатно даёт около 20 тысяч исходящих запросов в день и порядка 30 одновременных вызовов. Для беты на одной группе объявлений хватает с запасом. Когда цифры пойдут, переезжаем на сервер (папка `server/` в основном проекте MBR Bridge), логика та же.

Кто открыл бота и не нажал Start, не учитывается. IP в Apps Script не виден, поэтому лендинг узнаёт его сам через ipify (можно выключить в `config.js`).
