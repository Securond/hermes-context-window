# Hermes Context Window

Разбивка заполнения контекстного окна для **Hermes Desktop** в духе панели Context из OpenCode.

Значок в правом верхнем углу области чата открывает панель: сколько занято в окне модели, попадания в кэш промпта, карта контекста (treemap), прирост по ходам и две группы категорий.

![Панель «Контекст сессии»](docs/screenshot.png)

## Что показывает

**Сессия** — разговор, разложенный по частям сообщений:

| Категория | Что считается |
|---|---|
| Терминал | вызовы и вывод `terminal`, `execute_code`, `process_manage` |
| Рассуждения | блоки reasoning ассистента (реальное `reasoning_tokens`, если провайдер их отдаёт) |
| Файлы | `read_file`, `write_file`, `patch`, `search_files` |
| Изображения | вложения-картинки в сообщениях и `vision_analyze` |
| Сообщения | обычный текст пользователя и ассистента |
| Инструменты | все прочие инструменты |
| Навыки | `skill_view`, `skills_list`, `skill_manage` |
| Субагенты | `delegate_task` |
| Уведомления | системные сообщения |

**Настройка и правила** — системная часть из штатной разбивки Hermes: системный промпт, определения инструментов, правила, навыки, MCP, память.

Плюс:

- процент заполнения и `N / M токенов` (живой счётчик Hermes);
- попадания в кэш промпта (`96.77% попаданий`) и состояние кэша (активен / холодный);
- карта контекста (treemap) со свободным местом;
- гистограмма «Прирост по ходу диалога».

## Как считается

OpenCode считает то же самое на сервере по частям запроса, отправленного модели, и калибрует оценку по измеренному `prompt_tokens`. Здесь так же, но источник — транскрипт сессии Hermes в `state.db`:

1. Разговорная часть: бэкенд плагина (`dashboard/plugin_api.py`) читает активные сообщения сессии из `state.db` **только на чтение** и оценивает токены по символам — обычный текст `/4.0`, плотный код и вывод инструментов `/3.5`; для reasoning берётся реальное число `reasoning_tokens` из `display_metadata`.
2. Системная часть: штатный RPC Hermes `session.context_breakdown` (системный промпт, инструменты, правила, навыки, MCP, память).
3. Калибровка: сумма оценок масштабируется к измеренному заполнению окна (`context_used`), поэтому доли категорий и итог в заголовке всегда согласованы.

Сети плагин не требует: ни одной исходящей заявки, ключей и учётных данных.

## Требования

- Hermes Agent `>= 1.0.8` с Hermes Desktop.
- Работает с любой моделью и провайдером; категории «Рассуждения» появятся только у reasoning-моделей, строка кэша — только у провайдеров, которые сообщают cache reads.

## Установка

```bash
# 1. установить плагин из репозитория
hermes plugins install Securond/hermes-context-window

# 2. включить Python-бэкенд (маршрут /api/plugins/context-window/breakdown)
hermes plugins enable context-window
```

Затем в Hermes Desktop: **Settings → Plugins** (Capabilities → Plugins) — включить десктопную часть `context-window`, если она ещё выключена. Готово: значок появится в правом верхнем углу области чата.

Обновление: `hermes plugins update context-window`.

### Установка вручную (разработка)

Скопировать файлы в профиль Hermes (`$HERMES_HOME` — обычно `~/.hermes`, в Windows `%LOCALAPPDATA%\hermes`):

```
plugins/context-window/plugin.yaml
plugins/context-window/__init__.py
plugins/context-window/dashboard/manifest.json
plugins/context-window/dashboard/plugin_api.py
plugins/context-window/desktop/plugin.js
```

затем `hermes plugins enable context-window` (или перезапустить Hermes Desktop — Electron сам разложит `desktop/` в `desktop-plugins/context-window/`).

## Структура

```
plugin.yaml               манифест плагина
__init__.py               пустая agent-половина (нужна загрузчику Hermes)
dashboard/manifest.json   точка входа dashboard-бэкенда
dashboard/plugin_api.py   GET /api/plugins/context-window/breakdown?session_id=…
desktop/plugin.js         UI: значок в chat.overlay + панель на SDK Hermes
docs/screenshot.png       скриншот панели
```

## Проверка

```bash
hermes plugins validate . --install-deps   # проверки каталога Hermes
hermes plugins doctor context-window       # discovery, манифест, import, register
curl "http://127.0.0.1:9119/api/plugins/context-window/health"   # бэкенд жив
```

## Приватность

Плагин читает только `state.db` активного профиля Hermes (read-only) и живые счётчики сессии из самого приложения. Он ничего не отправляет наружу, не хранит и не запрашивает учётные данные, не устанавливает зависимостей.

## Лицензия

MIT — см. [LICENSE](LICENSE).
