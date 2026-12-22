import type { Messages } from "../index.ts";

export default {
  // AuthGate & AuthTokenForm
  "LOOPBACK AIRLOCK": "ЛОКАЛНА КОМОРА",
  "ZERO PHONE-HOME · LOCAL LOOPBACK ONLY": "БЕЗ СПОЉНИХ ПОЗИВА · САМО ЛОКАЛНИ ПРИСТУП",
  "Connecting to local orchestration server...": "Повезивање са локалним сервером оркестрације...",
  Authentication: "Пријава",
  "Authenticate with your local server session": "Пријавите се у локалну сесију сервера",
  "Local owner token": "Локални токен власника",
  "Paste local owner token": "Налепите локални токен власника",
  "Hide token": "Сакриј токен",
  "Show token": "Прикажи токен",
  "Use the base64url-encoded contents of secrets/owner-token.bin in your Hobotnica data directory.":
    "Користите base64url кодирани садржај датотеке secrets/owner-token.bin у директоријуму података Хоботнице.",
  "Retrying...": "Поновни покушај...",
  "Retry connection": "Покушај поново",
  "Signing in...": "Пријављивање...",
  "Sign in": "Пријави се",
  "Close and reopen Hobotnica Desktop or sign in from your terminal.":
    "Затворите и поново отворите Hobotnica Desktop или се пријавите из терминала.",
  "Copy hobotnica open command": "Копирај команду hobotnica open",

  // ServerRuntimeSection
  "Server runtime": "Извршно окружење сервера",
  "Running build": "Покренута верзија",
  "Staged build": "Припремљена верзија",
  unknown: "непознато",
  "Waits for active runs, commands and requests to finish, then restarts.":
    "Чека да се заврше активна извршавања, команде и захтеви, па се поново покреће.",
  "Waits for active runs, commands and requests to finish, then restarts on the staged build.":
    "Чека да се заврше активна извршавања, команде и захтеви, па се поново покреће на припремљеној верзији.",
  "Cancel drain": "Откажи пражњење",
  "Drain & Restart when idle": "Испразни и поново покрени у мировању",
  "This server is not managed by the systemd user service. Activate builds with {command} and restart it manually.":
    "Овим сервером не управља кориснички systemd сервис. Активирајте верзије командом {command} и поново га покрените ручно.",

  // RemoveProjectConfirm
  "Failed to remove project.": "Уклањање пројекта није успело.",
  "All threads in this project (including archived and older threads) will be deleted and any running work will stop. Your project folder on disk is kept (clean thread worktrees may be cleaned up if worktree cleanup on delete is enabled).":
    "Све нити у овом пројекту (укључујући архивиране и старије нити) биће обрисане, а сваки активни рад биће заустављен. Фасцикла пројекта на диску остаје сачувана (чиста радна стабла нити могу бити уклоњена ако је укључено чишћење радних стабала при брисању).",
  "Remove {title} from Hobotnica?": "Уклонити {title} из Хоботнице?",
  "Only the registration is removed from Hobotnica ({path}).":
    "Из Хоботнице се уклања само регистрација ({path}).",
  "Only the registration is removed from Hobotnica.": "Из Хоботнице се уклања само регистрација.",
  "Your project folder on disk is kept.": "Фасцикла пројекта на диску остаје сачувана.",
  "Removing...": "Уклањање...",
  "Remove project and threads": "Уклони пројекат и нити",

  // GitHobotnicaDraftUI
  "Draft snippets from GitHobotnica": "Исечци нацрта из GitHobotnica",
  "From GitHobotnica: {title}": "Из GitHobotnica: {title}",
  External: "Спољни",
  "Insert into draft": "Уметни у нацрт",
  "Dismiss GitHobotnica draft {title}": "Склони GitHobotnica нацрт {title}",
  "Choose thread for GitHobotnica draft": "Изаберите нит за GitHobotnica нацрт",
  "Choose a thread to receive this draft:": "Изаберите нит за овај нацрт:",
  "From GitHobotnica: {title} ready in {thread}": "Из GitHobotnica: {title} спремно у {thread}",

  // PanelErrorBoundary
  "{panelName} error": "Грешка: {panelName}",
  "Reload app": "Поново учитај апликацију",
  "Hobotnica was updated": "Хоботница је ажурирана",
  "Panel failed to load": "Учитавање панела није успело",
  "Unexpected error": "Неочекивана грешка",
  "Close {panelName}": "Затвори {panelName}",

  // PullRequestPill & PullRequestPopover
  Checkout: "Радна копија",
  Setup: "Припрема",
  Review: "Преглед",
  Merge: "Спајање",
  "checking out": "преузимање",
  drifted: "одступило",
  "on branch": "на грани",
  "done with warnings": "завршено са упозорењима",
  failing: "неуспешне",
  passing: "пролазе",
  "not reported": "нису пријављене",
  closed: "затворен",
  approved: "одобрено",
  "changes requested": "тражене измене",
  "review required": "потребан преглед",
  "no decision": "без одлуке",
  conflicts: "сукоби",
  "rebase required": "потребан rebase",
  mergeable: "спремно за спајање",
  "mergeability unknown": "статус спајања непознат",
  "Pull request #{number} ({state})": "Захтев за спајање #{number} ({state})",
  "Pull request #{number} ({state}), {stage} {detail}":
    "Захтев за спајање #{number} ({state}), {stage}: {detail}",
  "Pull Request Details": "Детаљи захтева за спајање",
  Squash: "Сажимање",
  Rebase: "Ребазовање",
  "Fast-forward": "Брзо спајање",
  Approved: "Одобрено",
  "Changes requested": "Тражене измене",
  "Review required": "Потребан преглед",
  Mergeable: "Спремно за спајање",
  Conflicting: "У сукобу",
  "Open on GitHub": "Отвори на GitHub-у",
  "Open on GitLab": "Отвори на GitLab-у",
  "Open PR": "Отвори PR",
  "Pull Request #{number}": "Захтев за спајање #{number}",
  "Pull request #{number} details": "Детаљи захтева за спајање #{number}",
  "Refresh pull request": "Освежи захтев за спајање",
  "Close pull request popover": "Затвори детаље захтева за спајање",
  "{count} file": {
    one: "{count} датотека",
    few: "{count} датотеке",
    other: "{count} датотека",
  },
  "{count} files": {
    one: "{count} датотека",
    few: "{count} датотеке",
    other: "{count} датотека",
  },
  required: "обавезно",
  "Open check {name}": "Отвори проверу {name}",
  "No checks reported.": "Нема пријављених провера.",
  "Marking ready...": "Означавање спремним...",
  "Mark ready": "Означи као спремно",
  "Updating...": "Ажурирање...",
  "Update branch": "Ажурирај грану",
  "Merge method": "Начин спајања",
  "Merging...": "Спајање...",
  "Confirm {method}": "Потврди ({method})",
  "Loading head SHA...": "Учитавање head SHA...",
  "Head SHA unavailable": "Head SHA није доступан",
  "Merge ({method})": "Споји ({method})",

  // ProviderInstanceConfigForm
  "Saved, but the provider check failed: {detail}":
    "Сачувано, али провера провајдера није успела: {detail}",
  "Saved, but the provider check failed: the provider reported an error.":
    "Сачувано, али провера провајдера није успела: провајдер је пријавио грешку.",
  "Saved, but the provider check failed: model refresh failed: {error}":
    "Сачувано, али провера провајдера није успела: освежавање модела није успело: {error}",
  "Saved, with provider warning: {detail}": "Сачувано, уз упозорење провајдера: {detail}",
  "Settings saved (provider is disabled; live check skipped).":
    "Подешавања су сачувана (провајдер је искључен; провера уживо је прескочена).",
  "Settings saved, but the provider did not report a status yet.":
    "Подешавања су сачувана, али провајдер још није пријавио статус.",
  "Settings saved, but refreshing the provider failed: {error}":
    "Подешавања су сачувана, али освежавање провајдера није успело: {error}",
  "Sign-in link rejected: only https:// URLs are allowed.":
    "Веза за пријаву је одбијена: дозвољене су само https:// адресе.",
  "Antigravity sign-in failed.": "Пријава на Antigravity није успела.",
  "Connecting to Antigravity...": "Повезивање са Antigravity...",
  "Verifying sign-in & loading models...": "Провера пријаве и учитавање модела...",
  "Open Google sign-in, then paste the authorization code below.":
    "Отворите Google пријаву, а затим налепите код за ауторизацију испод.",
  "Open Google sign-in": "Отвори Google пријаву",
  "Paste authorization code or redirect URL": "Налепите код за ауторизацију или URL преусмеравања",
  "Antigravity authorization code": "Код за ауторизацију за Antigravity",
  "Submitting...": "Слање...",
  "Submit code": "Пошаљи код",
  "Switch to agy CLI sign-in": "Пређи на agy CLI пријаву",
  "Use agy CLI sign-in": "Користи agy CLI пријаву",
  "Sign in with Google": "Пријави се преко Google-а",
  "Signing out...": "Одјављивање...",
  "Sign out": "Одјави се",
  "Executable path is required.": "Путања извршне датотеке је обавезна.",
  "Paste the actual API key, not the saved key placeholder.":
    "Налепите прави API кључ, а не ознаку сачуваног кључа.",
  "Max output tokens must be a whole number 1024-262144.":
    "Максималан број излазних токена мора бити цео број од 1024 до 262144.",
  "Max turns must be a whole number 1-1000.":
    "Максималан број потеза мора бити цео број од 1 до 1000.",
  "Max concurrent subagents must be a whole number 1-64.":
    "Максималан број истовремених подагената мора бити цео број од 1 до 64.",
  "Configuration saved and provider check started.":
    "Конфигурација је сачувана и провера провајдера је покренута.",
  "GLM API key removed.": "GLM API кључ је уклоњен.",
  "Saved; enter a new key to replace": "Сачувано; унесите нови кључ за замену",
  "Z.AI API key": "Z.AI API кључ",
  "GLM API key": "GLM API кључ",
  "Remove key": "Уклони кључ",
  "Max output tokens": "Макс. излазних токена",
  "GLM max output tokens": "Макс. излазних токена за GLM",
  "65536-98304 recommended for GLM-5.3/5.4; keep 32768 for glm-5-turbo (128K context).":
    "Препоручено 65536-98304 за GLM-5.3/5.4; задржите 32768 за glm-5-turbo (128K контекст).",
  "Max turns per prompt": "Макс. потеза по упиту",
  "GLM max turns per prompt": "Макс. потеза по упиту за GLM",
  "250 recommended for deep tasks.": "Препоручено 250 за дубоке задатке.",
  "Max concurrent subagents": "Макс. истовремених подагената",
  "GLM max concurrent subagents": "Макс. истовремених подагената за GLM",
  "Default 3; adjust to match your GLM Coding Plan concurrency (for example 3-6).":
    "Подразумевано 3; прилагодите ограничењу вашег GLM Coding Plan-а (на пример 3-6).",
  "Executable path": "Путања извршне датотеке",
  "ACP Registry agent": "Агент из ACP регистра",
  "Use glm or glm-acp-agent as the executable when saving a GLM API key.":
    "Када чувате API кључ за GLM, користите извршну датотеку glm или glm-acp-agent.",
  "GLM executable path": "Путања извршне датотеке за GLM",
  "Extra args (optional)": "Додатни аргументи (опционо)",
  "GLM extra args": "Додатни аргументи за GLM",
  "Save & Test": "Сачувај и тестирај",
  "Instance ID {id} already belongs to the {driver} driver. Rename or remove that instance to configure GLM here.":
    "ID инстанце {id} већ припада драјверу {driver}. Преименујте или уклоните ту инстанцу да бисте овде конфигурисали GLM.",
  "Paste Z_AI_API_KEY above, or set Z_AI_API_KEY (or ZAI_API_KEY) in the Hobotnica systemd user environment.":
    "Налепите Z_AI_API_KEY изнад или поставите Z_AI_API_KEY (или ZAI_API_KEY) у корисничком systemd окружењу Хоботнице.",
  "Sessions per process must be a whole number 1-128.":
    "Број сесија по процесу мора бити цео број од 1 до 128.",
  "DeepSeek settings saved and provider refreshed.":
    "DeepSeek подешавања су сачувана и провајдер је освежен.",
  "DeepSeek API key removed.": "DeepSeek API кључ је уклоњен.",
  "DeepSeek API key": "DeepSeek API кључ",
  "Binary path": "Путања бинарне датотеке",
  "DeepSeek binary path": "Путања бинарне датотеке за DeepSeek",
  "DeepSeek home (optional)": "DeepSeek кућни директоријум (опционо)",
  "Private per-instance default": "Приватна подразумевана путања по инстанци",
  "DeepSeek home directory": "Кућни директоријум за DeepSeek",
  "Sessions/proc": "Сесија/процес",
  "DeepSeek sessions per process": "Број DeepSeek сесија по процесу",
  "Enable DeepSeek usage patch plugin": "Укључи DeepSeek додатак за праћење потрошње",
  "Usage patch plugin (opt-in exact token accounting)":
    "Додатак за потрошњу (опционо прецизно бројање токена)",
  "Instance ID {id} already belongs to the {driver} driver. Rename or remove that instance to configure DeepSeek here.":
    "ID инстанце {id} већ припада драјверу {driver}. Преименујте или уклоните ту инстанцу да бисте овде конфигурисали DeepSeek.",
  "Install the DeepSeek CLI: {command}": "Инсталирајте DeepSeek CLI: {command}",

  // AddProjectModal
  "Local folder": "Локална фасцикла",
  "GitHub repository": "GitHub репозиторијум",
  "Counting objects": "Бројање објеката",
  "Receiving objects": "Пријем објеката",
  "Resolving deltas": "Разрешавање разлика",
  "Checking out files": "Преузимање датотека",
  "New project": "Нови пројекат",
  "Start a new Git repository from a name": "Покрените нови Git репозиторијум из назива",
  "Browse a folder on disk": "Прегледајте фасциклу на диску",
  "Clone from a remote URL": "Клонирајте са удаљене URL адресе",
  "Clone owner/repo from GitHub": "Клонирајте owner/repo са GitHub-а",
  "Close add project dialog": "Затвори дијалог за додавање пројекта",
  "Back to sources": "Назад на изворе",
  Sources: "Извори",
  "Choose a destination directory.": "Изаберите одредишни директоријум.",
  "Enter a Git remote URL.": "Унесите удаљену Git URL адресу.",
  Stalled: "Застој",
  "In progress": "У току",
  "Clone in progress": "Клонирање у току",
  "Closing keeps this clone running in the background.":
    "Затварањем се ово клонирање наставља у позадини.",
  "Clone failed.": "Клонирање није успело.",
  "Clone cancelled.": "Клонирање је отказано.",
  Select: "Изабери",
  Up: "Горе",
  Create: "Направи",
  "Look up": "Пронађи",
  Clone: "Клонирај",
  "Cloning {repo} ({stage})": "Клонирање {repo} ({stage})",
  "Filter sources or paste path / URL / owner/repo...":
    "Филтрирајте изворе или налепите путању / URL / owner/repo...",
  "Filter sources or paste path, URL, or owner/repo":
    "Филтрирај изворе или налепи путању, URL или owner/repo",
  "Open {value} in {source}": "Отвори {value} у {source}",
  "Project sources": "Извори пројекта",
  "No matching sources.": "Нема одговарајућих извора.",
  "Project created at {path}, but the initial Git commit failed.":
    "Пројекат је направљен на путањи {path}, али почетни Git commit није успео.",
  "Project name": "Назив пројекта",
  "Parent directory": "Надређени директоријум",
  "Creates {path} with README & initial Git commit":
    "Прави {path} са README датотеком и почетним Git commit-ом",
  "Creating...": "Креирање...",
  "Create project": "Направи пројекат",
  "Current directory path": "Путања тренутног директоријума",
  "Filter folders or paste path...": "Филтрирајте фасцикле или налепите путању...",
  "Filter folders or paste path": "Филтрирај фасцикле или налепи путању",
  ".hidden": ".скривене",
  Folders: "Фасцикле",
  "Loading folders...": "Учитавање фасцикли...",
  "No matching folders.": "Нема одговарајућих фасцикли.",
  "No subfolders in this directory.": "Нема подфасцикли у овом директоријуму.",
  "Already added": "Већ додато",
  "Showing first 500 folders. Type to filter.":
    "Приказано првих 500 фасцикли. Куцајте да филтрирате.",
  "Open in Files": "Отвори у датотекама",
  "Adding...": "Додавање...",
  "Remote URL": "Удаљени URL",
  "https://github.com/org/repo.git or git@github.com:org/repo.git":
    "https://github.com/org/repo.git или git@github.com:org/repo.git",
  "Destination directory": "Одредишни директоријум",
  "Starting clone...": "Покретање клонирања...",
  Repository: "Репозиторијум",
  "Looking up...": "Претрага...",
} satisfies Messages;
