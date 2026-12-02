# P04-C Workspace / Editor Adapter v0.1

The loopback pilot uses the Astra workspace styles, theme controls and existing WebPageEditor. It starts separately from the normal server and Pages builds. Component Editor runs with synthetic accounts and fresh Site v5 volumes. Existing v1–v4 storage profiles retain their own format and are opened by their corresponding launcher.

## Run locally

```sh
node node_modules/vite/bin/vite.js build --config pilot/web-page/vite.config.ts
node --import tsx pilot/web-page/start.ts --dev-password --port 4203
```

The Component Editor acceptance stand is `http://127.0.0.1:4203/`. Start the launcher only if the port is free. The launcher prints the loopback URL, process ID, and paths to the private access and volume files. Sign in with the configured DEV password. The one-time claim remains available to service tooling and is excluded from the browser UI. Keep all credentials and session handles out of logs and screenshots.

Create a site project, open its first page in My Documents and use Add page to create another page in the same project. Move between pages using the project page list. Use Layers or Canvas to select Hero. Apply validates the input and updates Canvas and Preview. Save submits the applied page. After a confirmed save, restart with `--resume PATH_TO_VOLUMES_JSON` and the same port, sign in, then reopen from My Documents.

```sh
node node_modules/playwright/cli.js test --config pilot/web-page/playwright.config.ts
```

## DEV-вход по постоянному паролю

Добавьте флаг `--dev-password` к команде запуска. Введите установленный Owner пароль в поле «Пароль» и нажмите «Войти» или Enter. Каждая вкладка получает независимую сессию на 15 минут с момента входа. В открытом редакторе «Повторная авторизация» проверяет владельца подтверждённой ревизии и сохраняет черновики, CAS и ожидающий receipt. «Выйти из сессии» отзывает сессию этой вкладки. Служебный claim по одноразовому коду сохраняется в DEV Backend с прежним сроком сессии 60 секунд.

Verifier Argon2id-v1 хранится вне Git в `~/.zarya-local-dev/owner-argon2id-v1.json`. Для первоначальной установки Owner может запустить в обычном интерактивном терминале `node --import tsx pilot/web-page/set-dev-password.ts`. Ввод скрыт. Команда сохраняет только verifier и не перезаписывает существующий файл. Пять неудачных попыток за минутное окно процесса включают временную блокировку. Пароль остаётся действительным после рестарта, сессии выдаются заново.

Для повторного запуска используйте `node --import tsx pilot/web-page/start.ts --dev-password --resume PATH_TO_VOLUMES_JSON --port PORT` после завершения процесса, использующего эти тома. Режим доступен только этому loopback-пилоту.

## Структура сайта

В «Моих документах» нажмите «Открыть структуру сайта». Из Canvas доступно действие «Структура сайта». Добавьте страницы, задайте название в навигации и slug, переставьте страницы и выберите главную. Сохраните структуру отдельно от Hero. Preview открывает подтверждённое содержимое по локальным адресам `#/` и `#/slug`.

Изменение структуры сохраняет новый ProjectRevision через CAS. Document ID, DocumentRevision и SHA-256 страниц сохраняются. Receipt закрепляет версию структуры и её связи со страницами. При явном отказе очереди `C_CAPACITY` на запрос сохранения черновик и основание CAS сохраняются, а Save снова доступен вручную. При потере ответа «Проверить receipt» запрашивает статус исходной команды. При конфликте правки страниц и структуры остаются во вкладке. Их можно скопировать перед выходом и затем перенести в актуальный проект.

Список документов ограничен 32 строками на владельца. При неполном списке сохранение структуры заблокировано. Для перезапуска Site v4 используйте `--resume` с файлом томов именно этого стенда. Для прежних Preview сохраняется их синтетический том v3.

## Общая оболочка сайта

Сохраните структуру, вернитесь в Canvas и выберите Header или Footer на холсте либо в слоях. Inspector показывает свойства и страницы, на которые повлияет изменение. Ссылки хранят Document ID. При открытии Preview адрес и подпись берутся из текущей структуры. В Preview сайта список «Страница Preview» позволяет проверить и страницы без ссылки в Header/Footer.

Подтверждение и «Сохранить Site Shell» записывают одну новую ProjectRevision с сохранением DocumentRevision и SHA-256 всех страниц. При конфликте копия включает черновики общей оболочки, структуры и изменённых страниц. Подтверждённый отказ очереди позволяет повторить команду вручную с прежней ожидаемой ProjectRevision. При неизвестном исходе сверяется только исходный receipt.

Site v4 читает старые снимки без оболочки. Канонические снимки с оболочкой требуют сборку с поддержкой Site Shell. У существующего Site Manifest на 4201 свой синтетический том. Для Site Shell 4202 используйте исключительно его собственный том.

## Design system boundaries

- WDeaf PRO supplies the existing shared primitives and verified token catalog. Existing consumers such as Workspace chat icons and standard modal close buttons keep using them.
- ZARYA Brand Tokens live under `.zarya.zs-platform`. The `--ws-*` aliases adapt the existing Workspace controls. The WebPage Renderer and its document palette stay independent.
- Access forms, project rows, the page strip and receipt states use native controls with `.live-*` and existing `.z-button` styles. Canvas chrome and Layers use `.ze-*` and Studio glyphs. The pilot keeps its existing asset allowlist. Compare these shell patterns with WDeaf during the joint inventory before migrating them.

## UX handoff

| State | Editor behavior |
|---|---|
| Draft | Inspector inputs differ from the applied document. Preview shows applied content. Cancel restores input from the applied document. |
| Applied | The existing validator accepted the change. Save can submit the applied version using the confirmed ProjectRevision as its CAS precondition. |
| Saving | One immutable command is in flight. Inspector edits can continue. |
| Saved | The returned receipt matches the operation, idempotency key, project, parent revision, Document ID, pinned context and exact UTF-8 digest. A late receipt only advances the confirmed revision for its own command. |
| Conflict | Inputs and applied content stay in the editor. Copy the current Hero fields from every changed page, including unapplied input. The copy is a JSON list with the saved page title, Document ID and current heading and body for each changed page. Confirm leaving, then find the applicable pages in the current project, transfer the fields by hand, apply and save each page. If clipboard access fails, copy from the read-only text area. |
| Session expired | Enter the local DEV password under «Повторная авторизация» in the editor or Workspace. The new session must belong to the same synthetic account. The editor also checks access to the exact open revision. Applied work and Inspector input stay in the tab. If the server confirms refusal before storage, repeat the action manually after sign-in. |
| Unknown outcome | Keep the original command in memory and use the status endpoint. Sign in again if needed, then click «Проверить receipt». Recovery never sends another write. |
| Receipt window expired | The status endpoint returns HTTP 410 only for an authenticated, matching Workspace write whose server-side receipt window has expired. This confirms the deadline only. A missing intent or temporary storage failure remains unknown. Refresh My Documents and open a verified revision. On leaving an editor with unsaved changes, per-page Inspector input, applied edits, and structure or shell drafts are kept as a copy in the tab for manual recovery. |
| Error | Show the error and retain current editor input. My Documents can retry its read or prompt for a new password sign-in when no operation is pending. |

Add and Save use the same ProjectRevision CAS head. They return an owner-scoped receipt and a DocumentRevision for the affected page. Other pages retain their own revision and digest. The adapter keeps separate Inspector drafts and applied changes for opened pages. Returning to Workspace lists changed pages and offers a copy of all edits, a return to editing and an explicit discard action. Page names in navigation and in the editor heading come from the last saved Hero heading. My Documents can report a truncated list.

The document locator consists of the ProjectRevision reference and Document ID. My Documents supplies the confirmed DocumentRevision ID and SHA-256. Read checks both against the response and hashes the returned UTF-8 bytes before initializing the editor.

Drafts and pending receipt commands live in the tab. Closing the tab discards them. Confirmed revisions survive a server restart. Session claim and document traffic are limited to this opt-in loopback profile. Production/P05 remains blocked.

Manual screen-reader verification and EN localization remain open.

## Component Editor v0.1

Добавьте секцию «Текст» в Layers. Inspector редактирует заголовок и текст выбранной секции. Canvas, Layers и Preview используют стабильный ID. Поддерживаются до 12 секций с перестановкой и удалением. Undo/Redo хранит до 50 локальных действий на страницу. Примените или отмените текущий ввод перед Undo/Redo и Save.

Первый Save страницы с секциями создаёт DocumentRevision формата WebPage 0.2. Прежняя 0.1 остаётся в истории. Другие страницы и Site Shell сохраняют свои форматы. До расширения экспортного контракта Web Export принимает только 0.1. Для пилота нужен свежий синтетический том v5.

### Unified Workspace stabilization gate

A parked Studio retains its initial project and revision, pending operations, page drafts, and the selected Site Preview document and route in the tab. On resume, an interrupted initial read can run again. A current read refusal exposes an explicit retry. A confirmed Create admission refusal preserves the first page title for a manual retry. An uncertain Create must be reconciled before another creation.

Re-acceptance covers repeated A → B → A navigation from a secondary route, exact Preview/Editor document identity, failed and late reads, and zero writes during navigation. Runtime queue hardening has its own review. After its separately authorized integration, sync this branch and repeat the gates on the resulting HEAD.

Deferred UX backlog: distinguish identically named projects in cards and open Studio controls, and show human-readable project and page names alongside recovery IDs.
