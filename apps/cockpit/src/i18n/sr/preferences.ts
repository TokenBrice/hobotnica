import type { Messages } from "../index.ts";

const MODELS = { one: "{count} модел", few: "{count} модела", other: "{count} модела" };
const ROSTERS = { one: "састав", few: "састава", other: "састава" };

export default {
  Voice: "Глас",
  "Voice dictation shortcut": "Пречица за диктирање",
  "Change this shortcut in Settings -> Voice.":
    "Пречицу можете променити у одељку Подешавања -> Глас.",
  "Not set": "Није подешено",
  Hold: "Држање",
  Enabled: "Укључено",
  "Shortcut & trigger": "Пречица и начин активирања",
  "Press a key...": "Притисните тастер...",
  "Enabled by project": "Омогућено у пројекту",
  "Instance ID {id} already belongs to {driver}.":
    "ID инстанце {id} већ припада драјверу {driver}.",
  "Voice will intercept {shortcut} even when typing or navigating in the composer.":
    "Глас ће пресрести {shortcut} и током куцања или кретања у уређивачу порука.",
  "Use shortcut anyway": "Ипак употреби пречицу",
  "Record shortcut": "Забележи пречицу",
  Clear: "Обриши",
  Reset: "Врати подразумевано",
  "Voice takes priority over {action} ({shortcut}).":
    "Снимање гласа има предност над радњом „{action}“ ({shortcut}).",
  "Trigger mode": "Начин активирања",
  "In Auto, tap to toggle or hold for at least 300 ms and release to stop.":
    "У аутоматском режиму кратко притисните за укључивање или искључивање, или држите најмање 300 мс и отпустите за крај.",
  "Auto (tap or hold)": "Аутоматски (притисак или држање)",
  "Hold (push-to-talk)": "Држање (држите док говорите)",
  Toggle: "Укључивање и искључивање",
  "Global Hyprland bindings can run {start}, {stop} or {toggle}.":
    "Глобалне пречице у Hyprland-у могу да покрену {start}, {stop} или {toggle}.",
  Dictionary: "Речник",
  "Personal words": "Личне речи",
  "Add preferred spellings and up to 8 spoken aliases per term. Each can have up to 128 characters.":
    "Унесите жељени запис и до 8 изговорених варијанти по појму. Сваки унос може имати до 128 знакова.",
  Term: "Појам",
  "Aliases (comma-separated)": "Варијанте (одвојене зарезима)",
  "Prompt only": "Само за препознавање",
  "Prompt only helps recognition without replacing words in the transcript.":
    "Опција „Само за препознавање“ помаже при препознавању говора без замене речи у транскрипту.",
  "Another dictionary entry already uses {words}.":
    "У другом уносу у речнику већ се користи {words}.",
  "Edit {term}": "Уреди појам „{term}“",
  "Remove {term}": "Уклони појам „{term}“",
  "{project} · hobotnica.json": "{project} · hobotnica.json",
  "Transcript cleanup (optional)": "Сређивање транскрипта (опционо)",
  "Cleanup model": "Модел за сређивање",
  "Select a model...": "Изаберите модел...",
  "{generator} / Enter model ID...": "{generator} / Унесите ИД модела...",
  "Model ID": "ИД модела",
  "Enable transcript cleanup": "Укључи сређивање транскрипта",
  "By enabling cleanup, you agree to send raw transcripts, spelling hints and optional draft context only to the selected model. Cleanup runs in an empty directory outside your repository. It never switches models or providers.":
    "Укључивањем сређивања пристајете да се изворни транскрипти, смернице за писање и опциони контекст нацрта шаљу само изабраном моделу. Сређивање се покреће у празној фасцикли ван вашег репозиторијума. Модел и провајдер се никада не мењају аутоматски.",
  "Cleanup consent": "Сагласност за сређивање",
  "Revoke consent": "Повуци сагласност",
  "Correction cue": "Знак за исправку",
  "A phrase that signals a correction, such as “actually”.":
    "Израз којим најављујете исправку, на пример „исправка“.",
  "PipeWire capture, local STT": "Снимање преко PipeWire-а и локално препознавање говора",
  "Local microphone capture, speech-to-text endpoint, and external dictation bridge.":
    "Локално снимање микрофоном, адреса сервиса за препознавање говора и мост за спољно диктирање.",
  "Voice capture": "Снимање гласа",
  "Checking...": "Провера...",
  "Enable voice recording": "Укључи снимање гласа",
  "Record into the composer and review the transcript before sending.":
    "Диктирајте текст поруке и прегледајте га пре слања.",
  "PipeWire and pw-record": "PipeWire и pw-record",
  "PipeWire: {socket} · pw-record: {recorder}": "PipeWire: {socket} · pw-record: {recorder}",
  "Microphone input": "Микрофонски улаз",
  "{label} (Default)": "{label} (подразумевани)",
  "Test microphone": "Провери микрофон",
  "Stop test": "Заустави проверу",
  "No sound detected": "Звук није откривен",
  "System default": "Системски подразумеван",
  "Maximum duration": "Најдуже трајање снимка",
  "{seconds} s": "{seconds} с",
  "Local speech-to-text": "Локално претварање говора у текст",
  "Loopback base URL": "Основна URL адреса на локалном рачунару",
  "Use HTTP or HTTPS on localhost, 127.x.x.x or [::1] without credentials, query or fragment.":
    "Користите HTTP или HTTPS на адреси localhost, 127.x.x.x или [::1], без приступних података, упита или фрагмента.",
  "Speech endpoint": "Сервис за препознавање говора",
  "Test reachability without recording audio.": "Проверите доступност сервиса без снимања звука.",
  "Test connection": "Провери везу",
  "OK · {latency} ms": "У реду · {latency} мс",
  "Loaded models: {models}": "Учитани модели: {models}",
  "The configured model was not found in the loaded models.":
    "Подешени модел није пронађен међу учитаним моделима.",
  "Realtime handshake: Ready": "Успостављање везе у реалном времену: доступно",
  "Realtime handshake: Unavailable": "Успостављање везе у реалном времену: недоступно",
  "Connection failed": "Повезивање није успело",
  "Offline final pass": "Завршна транскрипција након снимања",
  "Re-transcribe the full recording after stopping for higher accuracy while keeping live streaming preview.":
    "Након заустављања поново транскрибује цео снимак ради веће тачности, уз задржан приказ текста уживо.",
  "Final pass URL": "URL адреса завршне транскрипције",
  "Same as live endpoint": "Иста као адреса за препознавање уживо",
  "Final pass model": "Модел завршне транскрипције",
  "Same as live model": "Исти као модел за препознавање уживо",
  "Send dictionary prompt to final pass": "Шаљи речник као упит завршној транскрипцији",
  "Turn off if your final-pass server rejects prompts.":
    "Искључите ако сервер за завршну транскрипцију одбија упите.",
  "Final pass endpoint": "Сервис за завршну транскрипцију",
  "Test final pass": "Провери завршну транскрипцију",
  Language: "Језик",
  "Auto (multilingual)": "Аутоматски (више језика)",
  English: "Енглески",
  Serbian: "Српски",
  German: "Немачки",
  French: "Француски",
  Spanish: "Шпански",
  Russian: "Руски",
  // Settings console chrome
  "Unsaved edits": "Несачуване измене",
  roster: ROSTERS,
  rosters: ROSTERS,
  "Settings sections": "Одељци подешавања",
  Console: "Конзола",
  "Settings tabs": "Картице подешавања",
  switch: "промени",
  close: "затвори",
  "Close settings": "Затвори подешавања",
  "General sections": "Одељци општих подешавања",
  "Providers & Auth sections": "Одељци провајдера и пријаве",
  "Discard unsaved edits": "Одбаци несачуване измене",
  "Discard unsaved edits?": "Одбацити несачуване измене?",
  "Same driver": "Исти драјвер",
  "Cross-provider": "Међу провајдерима",
  On: "Укључено",
  Off: "Искључено",
  Saved: "Сачувано",
  Unsaved: "Несачувано",

  // Tabs and sections
  "Sign-in, binaries, limits": "Пријава, програми, ограничења",
  "Provider connections, sign-in, and quota routing.":
    "Везе провајдера, пријава и усмеравање квота.",
  "Interface, defaults, projects": "Интерфејс, подразумевано, пројекти",
  "How the cockpit looks and how new work starts.": "Како кокпит изгледа и како почиње нови рад.",
  "Rosters and delegation": "Састави и делегирање",
  "Named agent rosters the orchestrator can delegate across, and the guidance it reads.":
    "Именовани састави агената међу којима оркестратор може да делегира и смернице које чита.",
  "Shortcut reference": "Преглед пречица",
  "Every cockpit shortcut, read-only.": "Све пречице кокпита, само за читање.",
  Interface: "Интерфејс",
  "Theme, HUD chrome, and how the thread stream reads.":
    "Тема, изглед контрола и приказ разговора.",
  Defaults: "Подразумевано",
  "The model, permissions, and workspace every new thread starts with.":
    "Модел, дозволе и радни простор са којима почиње свака нова нит.",
  "Where projects live, which are registered, and when threads settle.":
    "Где се пројекти налазе, који су регистровани и када се нити завршавају.",
  Integrations: "Интеграције",
  "Desktop notifications, Wayland presence, and the ClaudeVille bridge.":
    "Обавештења на радној површини, Wayland присуство и ClaudeVille мост.",
  System: "Систем",
  "The running server build and the raw settings file.":
    "Покренута верзија сервера и сирова датотека подешавања.",
  Connections: "Везе",
  "Binaries, sign-in, and per-provider configuration.":
    "Програми, пријава и конфигурација појединачних провајдера.",
  "Quota failover policy, the fallback chain, and quota reports.":
    "Правило резервног пребацивања, резервни ланац и извештаји о квоти.",

  // Keybindings reference
  "Letter shortcuts follow your keyboard layout (AZERTY-safe). Number shortcuts use the number row keys on any layout.":
    "Словне пречице прате ваш распоред тастатуре (безбедно и за AZERTY). Бројчане пречице користе тастере из реда бројева на сваком распореду.",
  Shortcut: "Пречица",
  Action: "Радња",
  "Open Command Palette": "Отвори палету команди",
  "Show or hide Threads": "Прикажи или сакриј нити",
  "Open Model Picker": "Отвори избор модела",
  "Select numbered visible model in Model Picker":
    "Изабери нумерисани видљиви модел у избору модела",
  "Find in active conversation (press again for Threads search)":
    "Пронађи у активном разговору (притисни поново за претрагу нити)",
  "Switch to previous open pane": "Пређи на претходни отворени панел",
  "Switch to next open pane": "Пређи на следећи отворени панел",
  "Step between prompts in the active timeline": "Кретање између упита у активном разговору",
  "Focus the selected chat’s composer": "Фокусирај поље за поруку изабраног разговора",
  "Toggle Fleet for the selected chat": "Прикажи или сакриј Флоту за изабрани разговор",
  "Focus or toggle Live Child Inspector": "Фокусирај, прикажи или сакриј праћење подагента уживо",
  "Toggle Focus for the selected chat": "Укључи или искључи фокус за изабрани разговор",
  "Return to the conversation workspace": "Врати се у радни простор разговора",
  "Open Neural Grid": "Отвори Неуронску мрежу",
  "Open Triage": "Отвори Тријажу",
  "Toggle task list / run bar": "Прикажи или сакриј листу задатака / траку покретања",
  "Toggle Half-tile Split": "Укључи или искључи поделу на пола",
  "Open Council or compare the selected seats": "Отвори Веће или упореди изабрана места",
  "Pin active subagent to Compare": "Закачи активног подагента у Упореди",
  "Jump to oldest Needs You item": "Иди на најстарији захтев који чека на вас",
  "Send message (or Queue while active)": "Пошаљи поруку (или стави у ред док ради)",
  "Steer, Interrupt & restart, or Queue as shown (Send when idle). With an empty draft, send the first queued message if available.":
    "Усмери, прекини и поново покрени или стави у ред, како је приказано (пошаљи када мирује). Ако је нацрт празан, пошаљи прву поруку из реда ако је доступна.",
  "Open a palette thread beside this one, or insert a newline in the composer":
    "Отвори нит из палете поред ове или убаци нови ред у поље за поруку",
  "Close active modal, popover, or panel": "Затвори активни модални прозор, облачић или панел",

  // General > Interface
  "Nightrunner (default)": "Nightrunner (подразумевано)",
  "Caelestia M3 (live)": "Caelestia M3 (уживо)",
  Stealth: "Прикривено",
  Tactical: "Тактичко",
  Overdrive: "Појачано",
  Comfortable: "Удобна",
  Wide: "Широка",
  Full: "Пуна",
  "Active scheme: {scheme}": "Активна шема: {scheme}",
  "Active scheme: Caelestia M3": "Активна шема: Caelestia M3",
  "Fallback to {theme}: {reason}": "Враћено на {theme}: {reason}",
  Display: "Приказ",
  "Palette and chrome for the whole cockpit.": "Палета и оквир за цео кокпит.",
  Theme: "Тема",
  "Nightrunner navy HUD, the neutral Obsidian charcoal, or live dark Material 3 tokens from Caelestia.":
    "Nightrunner HUD у тамноплавој, неутрални угљеносиви Obsidian или живи тамни Material 3 токени из Caelestia.",
  "HUD intensity": "Интензитет HUD-а",
  "How loud the HUD chrome is: quiet edges, balanced, or sharp luminous trims.":
    "Изаберите колико ће оквири и светлосни ефекти бити уочљиви.",
  Reading: "Читање",
  "How the thread stream lays out.": "Распоред порука у разговору.",
  "Stream width": "Ширина тока",
  "Maximum reading measure for the thread stream and composer.":
    "Највећа ширина за читање тока нити и поља за поруку.",
  "Tool grouping": "Груписање алата",
  "Keep tool rows raw, group routine tool bursts, or roll completed turns into a single summary ledger.":
    "Прикажи редове алата изворно, групиши рутинске низове или сажми завршене потезе у један ред.",
  "Routine tools": "Рутински алати",
  "Finished turns": "Завршени потези",
  "Show raw delegation tool calls in timeline":
    "Прикажи изворне позиве алата за делегирање у разговору",
  "Display low-level subagent dispatch and status tool rows alongside wave cards.":
    "Приказује редове алата нижег нивоа за слање и статус подагената уз картице таласа.",

  // General > Defaults
  "Local root": "Локални корен",
  "Model & permissions": "Модел и дозволе",
  "What a new thread runs and how much it may do without asking.":
    "Шта нова нит покреће и колико сме да ради без питања.",
  "Automatic uses the first ready provider.": "Аутоматски избор користи први спреман провајдер.",
  "Automatic (first ready provider)": "Аутоматски (први спреман провајдер)",
  "Default permissions": "Подразумеване дозволе",
  "Workspace & mode": "Радни простор и режим",
  "Where new threads start and how they begin.": "Где нове нити почињу и како започињу.",
  "Default workspace mode": "Подразумевани режим радног простора",
  "Start new threads in the repository root or an isolated git worktree.":
    "Покрећите нове нити у корену репозиторијума или у изолованом git радном стаблу.",
  "New worktrees fetch latest remote ref": "Нова радна стабла преузимају најновију удаљену ref",
  "Fetch and branch from origin when creating isolated worktrees.":
    "Преузима и прави грану из origin при прављењу изолованих радних стабала.",
  "Default interaction mode": "Подразумевани режим рада",
  "Start new threads in Plan mode or work directly. Project defaults still apply.":
    "Покрећите нове нити у режиму плана или радите директно. Подразумевана подешавања пројекта и даље важе.",

  // General > Projects
  "Auto-settle days must be a positive whole number up to 90 or blank to disable.":
    "Број дана за аутоматско завршавање мора бити позитиван цео број до 90 или празно поље за искључивање.",
  Locations: "Локације",
  "Where Hobotnica clones, creates, and isolates project work.":
    "Где Hobotnica клонира, прави и изолује рад на пројектима.",
  "Clone / Add Project base directory": "Основни директоријум за клонирање / додавање пројекта",
  "Where the Clone and Add Project dialogs start.":
    "Одакле почињу дијалози за клонирање и додавање пројекта.",
  "New projects root": "Корен нових пројеката",
  "Worktrees directory": "Директоријум радних стабала",
  "Registered projects": "Регистровани пројекти",
  "Removing a project unregisters it. Its folder on disk is kept.":
    "Уклањањем пројекта поништава се његова регистрација. Фасцикла на диску остаје.",
  "No projects registered yet.": "Још нема регистрованих пројеката.",
  "Built-in scratch workspace cannot be removed":
    "Уграђени привремени радни простор не може да се уклони",
  "Projects can be removed once server settings load":
    "Пројекти могу да се уклоне када се учитају подешавања сервера",
  "Remove project (files on disk are kept)": "Уклони пројекат (датотеке на диску остају)",
  "Thread lifecycle": "Животни циклус нити",
  "When threads move to Settled on their own.": "Када нити саме прелазе у завршене.",
  "Auto-settle inactive threads after (days)": "Аутоматски заврши неактивне нити након (дана)",
  "Leave blank to keep threads active until settled manually.":
    "Оставите празно да нити остану активне док их ручно не завршите.",
  "Auto-settle thread on PR merge": "Аутоматски заврши нит при спајању PR-а",
  "Move threads to Settled automatically once their linked PR merges.":
    "Аутоматски премешта нити у завршене када се повезани PR споји.",

  // General > Integrations
  "Loopback default (127.0.0.1:4000)": "Подразумевани loopback (127.0.0.1:4000)",
  "Connected / Focused": "Повезано / Фокусирано",
  "Offline / Unreachable: start ClaudeVille on 127.0.0.1:4000":
    "Ван мреже / Недоступно: покрените ClaudeVille на 127.0.0.1:4000",
  "Bridge rejected request: {detail}": "Мост је одбио захтев: {detail}",
  "Bridge rejected request.": "Мост је одбио захтев.",
  "Loopback URL": "Loopback адреса",
  "Token path": "Путања токена",
  "Eligible subagents": "Подобни подагенти",
  "(excludes provider-native, {total} total tracked)":
    "(без изворних подагената провајдера, укупно праћених: {total})",
  "Portrait asset version: {version}": "Верзија ресурса портрета: {version}",
  "Portraits: Available · {version}": "Портрети: доступни · {version}",
  "Portraits: Available": "Портрети: доступни",
  "Portraits: Unavailable": "Портрети: недоступни",
  Desktop: "Радна површина",
  "Local signals outside the cockpit window.": "Локални сигнали ван прозора кокпита.",
  "Desktop notifications": "Обавештења на радној површини",
  "Send local notify-send alerts when Hobotnica is unfocused. Needs you notifies only on approvals, questions, secrets, and paused tasks; All also notifies when runs or waves finish.":
    "Шаље локална notify-send упозорења када Hobotnica није у фокусу. „Чека на вас“ обавештава само о одобрењима, питањима, тајнама и паузираним задацима; „Све“ обавештава и када се покретања или таласи заврше.",
  "External dictation bridge": "Мост за спољно диктирање",
  "Let a local dictation tool add or replace draft text without sending it.":
    "Дозволи локалном алату за диктирање да допуни или замени текст нацрта без слања.",
  "Wayland / Hyprland presence": "Wayland / Hyprland присуство",
  "Publish local workspace status for Waybar, tray badges, and Hyprland desktop integrations.":
    "Објављује локални статус радног простора за Waybar, ознаке у системској палети и Hyprland интеграције радне површине.",
  "ClaudeVille bridge": "ClaudeVille мост",
  "Streams app-owned subagent telemetry to ClaudeVille over loopback only.":
    "Шаље телеметрију подагената апликације у ClaudeVille искључиво преко loopback-а.",
  "Show ClaudeVille agent portraits": "Прикажи портрете агената из ClaudeVille-а",
  "Display pixel-art ClaudeVille villager portraits in the navigation rail, fleet, waves, and inspector when ClaudeVille is running on loopback.":
    "Приказује пиксел-арт портрете становника ClaudeVille-а у навигационој траци, Флоти, таласима и инспектору када ClaudeVille ради на loopback-у.",
  "Connection check": "Провера везе",
  "Ping ClaudeVille on loopback and raise its window if running.":
    "Пингује ClaudeVille на loopback-у и подиже његов прозор ако ради.",
  "Test Connection / Focus ClaudeVille": "Тестирај везу / Фокусирај ClaudeVille",
  "Connection details": "Детаљи везе",

  // General > System
  "Settings file": "Датотека подешавања",
  "Advanced server settings, opened in your configured editor.":
    "Напредна подешавања сервера, отварају се у подешеном уређивачу.",
  "Waiting for the server": "Чека се сервер",
  "Open settings.json in editor": "Отвори settings.json у уређивачу",

  // Providers & Auth > Connections
  "Not installed": "Није инсталирано",
  Error: "Грешка",
  Installed: "Инсталирано",
  "Not found": "Није пронађено",
  Authenticated: "Пријављено",
  Unauthenticated: "Није пријављено",
  Binary: "Програм",
  Account: "Налог",
  Models: "Модели",
  "{count} model": MODELS,
  "Catalog empty": "Каталог је празан",
  "Binary path": "Путања програма",
  "API key, executable, limits": "API кључ, извршни програм, ограничења",
  "API key, binary, sessions": "API кључ, програм, сесије",
  "Refresh {name}": "Освежи {name}",
  "Refresh status and models": "Освежи статус и моделе",
  Enable: "Укључи",
  Disable: "Искључи",
  "Sign in from a terminal:": "Пријавите се из терминала:",
  "Copy {name} login command": "Копирај команду за пријаву за {name}",
  Configuration: "Конфигурација",
  "the provider CLI": "CLI провајдера",
  "Check that {binary} exists and is executable, or set the binary path above or add it to PATH, then refresh.":
    "Проверите да ли {binary} постоји и да ли је извршив или подесите путању програма изнад или га додајте у PATH, па освежите.",
  "Check that {binary} exists and is executable, then Save & Test.":
    "Проверите да ли {binary} постоји и да ли је извршив, па изаберите „Сачувај и тестирај“.",
  "Check that {binary} exists and is executable, then refresh.":
    "Проверите да ли {binary} постоји и да ли је извршив, па освежите.",
  "Install {binary} or set the binary path above or add it to PATH, then refresh.":
    "Инсталирајте {binary} или подесите путању програма изнад или га додајте у PATH, па освежите.",
  "Install {binary} or set the executable path above, then Save & Test.":
    "Инсталирајте {binary} или подесите путању извршног програма изнад, па изаберите „Сачувај и тестирај“.",
  "Install {binary} or add it to PATH, then refresh.":
    "Инсталирајте {binary} или га додајте у PATH, па освежите.",
  "Model refresh failed: {error}": "Освежавање модела није успело: {error}",
  "Jump to provider": "Иди на провајдера",
  "Built-in providers": "Уграђени провајдери",
  "Additional providers": "Додатни провајдери",
  "Quota settings load with the server settings.":
    "Подешавања квоте се учитавају са подешавањима сервера.",

  // Providers & Auth > Limits & routing
  "A limited thread waits for you to choose how it continues.":
    "Ограничена нит чека да изаберете како ће наставити.",
  "A limited run continues on the next eligible chain entry with the same driver.":
    "Ограничено покретање наставља на следећој подобној ставци ланца са истим драјвером.",
  "A limited run continues on the next eligible chain entry from any provider.":
    "Ограничено покретање наставља на следећој подобној ставци ланца било ког провајдера.",
  "Reviewing {instance}": "Провера инстанце {instance}",
  "Failover settings are shared across providers.":
    "Подешавања резервног пребацивања важе за све провајдере.",
  "Failover policy": "Правило резервног пребацивања",
  "What a thread does when its model hits a quota limit.":
    "Шта нит ради када њен модел достигне ограничење квоте.",
  "Automatic failover": "Аутоматско пребацивање",
  "Manual only": "Само ручно",
  "Same provider driver": "Исти драјвер провајдера",
  "Across eligible providers": "Међу подобним провајдерима",
  "Resume limited threads after reset": "Настави ограничене нити после ресетовања",
  "Continue automatically when the provider reports a reset time.":
    "Аутоматски наставља када провајдер пријави време ресетовања.",
  "Failover chain": "Резервни ланац",
  "When the current model hits a quota limit, try these models in order (up to {max} layers).":
    "Када тренутни модел достигне ограничење квоте, ови модели се пробају редом (највише {max} нивоа).",
  "Current model": "Тренутни модел",
  "The model a thread runs when it is limited.": "Модел који нит користи када је ограничена.",
  "Fallback {index}": "Резерва {index}",
  "Set fallback {index} first.": "Прво подесите резерву {index}.",
  "Optional. Pick a provider to add it.": "Опционо. Изаберите провајдера да бисте је додали.",
  "Fallback {index} provider": "Провајдер резерве {index}",
  "{id} (unavailable)": "{id} (недоступно)",
  "Fallback {index} model": "Модел резерве {index}",
  "Select provider": "Изаберите провајдера",
  "Fallback {index} {option}": "{option} за резерву {index}",
  "Background compaction": "Сажимање у позадини",
  "Let Codex compact context while it works, starting at 85% on supported versions. Applies to all Codex accounts on the next turn.":
    "Дозволи да Codex сажима контекст током рада, почев од 85% попуњености на подржаним верзијама. Важи за све Codex налоге од следећег потеза.",
  "Refresh Codex limits": "Освежи Codex ограничења",
  "Quota reports": "Извештаји о квоти",
  "Usage windows from every account currently reporting quota.":
    "Периоди потрошње са свих налога који тренутно пријављују квоту.",
  "Could not load quota reports.": "Учитавање извештаја о квоти није успело.",
  "No accounts are reporting quota.": "Ниједан налог не пријављује квоту.",

  // Teams & Rosters
  "Use up to 64 lowercase letters or digits with single hyphens between groups.":
    "Унесите до 64 мала латинична слова или цифре са по једном цртицом између група.",
  "Use up to 100 characters for the roster name.": "Назив састава може имати до 100 знакова.",
  "Edit roster": "Уреди састав",
  "Seats expand into delegated agents when a message mentions a keyword.":
    "Места се претварају у делегиране агенте када порука помене кључну реч.",
  "A roster defines a named set of agent models and efforts. When a message mentions one of its keywords, the orchestrating agent can delegate across those seats.":
    "Састав дефинише именовани скуп модела агената и нивоа напора. Када порука помене неку од његових кључних речи, оркестрирајући агент може да делегира међу тим местима.",
  "No rosters yet.": "Још нема састава.",
  "Overrides hobotnica.json": "Замењује hobotnica.json",
  "Confirm delete {name}": "Потврди брисање: {name}",
  "Confirm delete": "Потврди брисање",
  "Edit {name}": "Уреди {name}",
  "Duplicate {name}": "Дуплирај {name}",
  "{name} copy": "{name} копија",
  "This roster was deleted elsewhere while you were editing it.":
    "Овај састав је обрисан на другом месту док сте га уређивали.",
  "This roster changed elsewhere while you were editing it.":
    "Овај састав је измењен на другом месту док сте га уређивали.",
  Reload: "Поново учитај",
  "Save as copy": "Сачувај као копију",
  Overwrite: "Препиши",
  Duplicate: "Дуплирај",
  "Delete {name}": "Обриши {name}",
  "Shared by this repository in hobotnica.json. Override one to change it locally.":
    "Овај репозиторијум их дели у hobotnica.json. Замените један локално да бисте га изменили.",
  "Defined in hobotnica.json": "Дефинисан у hobotnica.json",
  "Overridden locally": "Замењен локално",
  "Override {name} locally": "Замени {name} локално",
  "Delegation guidance": "Смернице за делегирање",
  "Operator rules the orchestrating agent reads before it delegates.":
    "Правила оператора која оркестрирајући агент чита пре делегирања.",
  "The orchestrating agent reads this as operatorGuidance each time it calls orchestrator_capabilities, so an edit reaches a thread on its next call. At most 1,000 characters. A repository can add its own delegationGuidance in hobotnica.json, returned beside it as projectGuidance; this text wins a conflict.":
    "Оркестрирајући агент ово чита као operatorGuidance сваки пут када позове orchestrator_capabilities, па измена стиже до нити при следећем позиву. Највише 1.000 знакова. Репозиторијум може да дода сопствени delegationGuidance у hobotnica.json, који се враћа уз ово као projectGuidance; у случају сукоба предност има овај текст.",
  "Save guidance": "Сачувај смернице",

  // Roster editor
  Name: "Назив",
  "Roster name": "Назив састава",
  "Roster ID": "ID састава",
  "Keywords (comma separated)": "Кључне речи (одвојене зарезом)",
  "Roster keywords": "Кључне речи састава",
  "review council, security sweep": "веће за преглед, безбедносна провера",
  "{keywords} may match ordinary messages. Prefer a phrase.": {
    one: "Кључна реч {keywords} може да се поклопи са обичним порукама. Боље користите фразу.",
    few: "Кључне речи {keywords} могу да се поклопе са обичним порукама. Боље користите фразу.",
    other: "Кључне речи {keywords} могу да се поклопе са обичним порукама. Боље користите фразу.",
  },
  "Max parallel": "Највише паралелно",
  "Seats · {count}/{max}": "Места · {count}/{max}",
  "Add seat": "Додај место",
  "Seat {index} provider": "Провајдер места {index}",
  "Seat {index} model": "Модел места {index}",
  "Provider default": "Подразумевано за провајдера",
  "Seat {index} {option}": "{option} за место {index}",
  Count: "Број",
  "Seat {index} count": "Број за место {index}",
  "Provider {id} is not available right now.": "Провајдер {id} тренутно није доступан.",
  "Model {model} is not in the {provider} catalog.":
    "Модел {model} није у каталогу провајдера {provider}.",
  "Remove seat {index}": "Уклони место {index}",
  "Remove seat": "Уклони место",
  "Name is required.": "Назив је обавезан.",
  "ID is required.": "ID је обавезан.",
  'Another roster already uses the ID "{id}".': "Други састав већ користи ID „{id}“.",
  "Add at least one keyword.": "Додајте бар једну кључну реч.",
  "Add at least one seat.": "Додајте бар једно место.",
  "Seat counts must be positive whole numbers.": "Број места мора бити позитиван цео број.",
  "A roster can expand to at most {max} seats.": "Састав може да има највише {max} места.",
  "Waking after each seat allows at most {max} seats.":
    "Када се чека извештај сваког агента појединачно, састав може да има највише {max} места.",
  "Max parallel must be a positive whole number.":
    "Највише паралелно мора бити позитиван цео број.",
  ID: "ID",
  "Approve the highlighted inline request in the palette":
    "Одобри изабрани захтев у палети команди",
  "Deny the highlighted inline request in the palette": "Одбиј изабрани захтев у палети команди",
} satisfies Messages;
