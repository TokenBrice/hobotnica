import type { Messages } from "../index.ts";

const approvalCount = {
  one: "{count} одобрење",
  few: "{count} одобрења",
  other: "{count} одобрења",
};
const questionCount = { one: "{count} питање", few: "{count} питања", other: "{count} питања" };
const secretCount = { one: "{count} тајна", few: "{count} тајне", other: "{count} тајни" };
const fileCount = { one: "{count} фајл", few: "{count} фајла", other: "{count} фајлова" };
const backgroundTaskCount = {
  one: "⧗ ЧЕКА · {count} ПОЗАДИНСКИ ЗАДАТАК",
  few: "⧗ ЧЕКА · {count} ПОЗАДИНСКА ЗАДАТКА",
  other: "⧗ ЧЕКА · {count} ПОЗАДИНСКИХ ЗАДАТАКА",
};

export default {
  // Attention inbox rows
  "ACTION NEEDED": "ПОТРЕБНА ЈЕ ВАША РАДЊА",
  "Open thread": "Отвори нит",
  "Open the thread to see what the background task needs from you.":
    "Отворите нит да видите шта је потребно да урадите за позадински задатак.",
  "Approval required": "Потребно одобрење",
  "Question awaiting response": "Питање чека одговор",
  "{count} more in this thread": "Још {count} у овој нити",
  Approval: "Одобрење",
  Question: "Питање",
  Secret: "Тајна",

  // Needs You tray
  "Needs You": "Чека на вас",
  "Needs You action tray": "Радње које чекају на вас",
  Root: "Корен",
  "{count} approval": approvalCount,
  "{count} approvals": approvalCount,
  "{count} question": questionCount,
  "{count} questions": questionCount,
  "{count} secret": secretCount,
  "{count} secrets": secretCount,
  "{count} paused": {
    one: "{count} паузиран задатак",
    few: "{count} паузирана задатка",
    other: "{count} паузираних задатака",
  },
  "Pending action stepper": "Кретање кроз радње на чекању",
  "Previous pending action": "Претходна радња на чекању",
  "Next pending action": "Следећа радња на чекању",
  "{index} of {total}": "{index} од {total}",
  Single: "Појединачно",
  "Show all": "Прикажи све",
  Request: "Захтев",
  "Show full request": "Прикажи цео захтев",
  "Show less": "Прикажи мање",
  Expand: "Прошири",
  Collapse: "Скупи",
  "Pending actions": "Радње на чекању",
  "Pending action pages": "Странице радњи на чекању",
  "Previous page": "Претходна страница",
  "Next page": "Следећа страница",
  "Page {page} of {count}": "Страница {page} од {count}",
  "Escalated request": "Ескалирани захтев",
  "FULL ACCESS": "ПУН ПРИСТУП",
  "PUSH HOOK": "PUSH ХУК",
  "ESCALATION WARNING": "УПОЗОРЕЊЕ О ЕСКАЛАЦИЈИ",
  Subagent: "Подагент",
  "Inspect ↗": "Прегледај ↗",
  "▲ PAUSED // SEAT LIMIT": "▲ ПАУЗИРАНО // ОГРАНИЧЕЊЕ МЕСТА",

  // Approval card
  "▲ APPROVAL // {kind}": "▲ ОДОБРЕЊЕ // {kind}",
  COMMAND: "КОМАНДА",
  "FILE CHANGE": "ИЗМЕНА ФАЈЛА",
  "FILE READ": "ЧИТАЊЕ ФАЈЛА",
  "MCP INPUT": "MCP УНОС",
  PERMISSION: "ДОЗВОЛА",
  Approve: "Одобри",
  "Approve Session": "Одобри за сесију",
  Deny: "Одбиј",
  Decline: "Одбиј",
  "Ask rule triggered": "Активирано правило „питај”",
  "Safety check required": "Потребна безбедносна провера",
  "Approval required ({kind})": "Потребно одобрење ({kind})",
  "Loading approval details...": "Учитавање детаља одобрења...",
  "Request details unavailable.": "Детаљи захтева нису доступни.",
  "Request details unavailable: {error}": "Детаљи захтева нису доступни: {error}",
  "Push hooks": "Push хукови",
  "{count} file": fileCount,
  "{count} files": fileCount,
  "Optional decline reason...": "Разлог одбијања (опционо)...",
  "Approval feedback": "Повратна информација о одобрењу",

  // Question card
  "▲ QUESTION // INPUT": "▲ ПИТАЊЕ // УНОС",
  "Loading question details...": "Учитавање детаља питања...",
  "Unsupported attachment.": "Прилог није подржан.",
  "Please answer all required questions before submitting.":
    "Одговорите на сва обавезна питања пре слања.",
  optional: "опционо",
  "non-blocking": "не блокира",
  "Question steps": "Кораци питања",
  "Previous question": "Претходно питање",
  "Next question": "Следеће питање",
  "Question {number}": "Питање {number}",
  "Question {number} (answered)": "Питање {number} (одговорено)",
  "Or enter a custom answer...": "Или унесите свој одговор...",
  "Type your answer...": "Унесите одговор...",
  "Custom answer for {question}": "Сопствени одговор за {question}",
  "Drop files or choose files": "Превуците фајлове или их изаберите",
  "Uploading…": "Отпремање…",
  "Remove {name}": "Уклони {name}",
  "Sending...": "Слање...",
  "Send Answer": "Пошаљи одговор",

  // Secret card
  "▲ SECRET // VAULT": "▲ ТАЈНА // СЕФ",
  "Please complete all required fields.": "Попуните сва обавезна поља.",
  "Secret required": "Потребна тајна",
  "Loading secret request details...": "Учитавање детаља захтева за тајну...",
  "Open setup": "Отвори подешавање",
  "Enter secret value": "Унесите вредност тајне",
  "Show secret": "Прикажи тајну",
  "Kept in memory only · never saved to browser storage":
    "Чува се само у меморији · никад се не уписује у складиште прегледача",
  "Saving...": "Чување...",

  // Paused task continue
  "Optional follow-up": "Додатно упутство (опционо)",
  "Continue follow-up prompt": "Додатно упутство за наставак",
  "Continue in its original session ({count} left)":
    "Настави у првобитној сесији (преостало: {count})",
  "Continuing...": "Наставља се...",
  "Stopping...": "Заустављање...",

  // Quota limit strip
  Confirmed: "Потврђено",
  "Available fallbacks": "Доступне резерве",
  "Resets now": "Ресетује се сада",
  "Resets in {countdown}": "Ресетује се за {countdown}",
  "Switch options changed. Review the latest options.":
    "Опције за пребацивање су се промениле. Прегледајте најновије опције.",
  "Could not switch providers. Try again.": "Пребацивање провајдера није успело. Покушајте поново.",
  "Thread quota limit": "Ограничење квоте нити",
  Limited: "Ограничено",
  Exhausted: "Исцрпљено",
  "Switching…": "Пребацивање…",
  "Switch & Continue with {target}": "Пребаци и настави са {target}",
  "Quota unknown": "Квота непозната",
  "Could not load switch options.": "Учитавање опција за пребацивање није успело.",

  // Triage
  "EXEC APPROVAL": "ОДОБРЕЊЕ ИЗВРШАВАЊА",
  "SECRET REQUEST": "ЗАХТЕВ ЗА ТАЈНУ",
  "OPERATOR QUESTION": "ПИТАЊЕ ЗА ОПЕРАТЕРА",
  "PAUSED SEAT": "ПАУЗИРАНО МЕСТО",
  "MORE PENDING": "ЈОШ НА ЧЕКАЊУ",
  FLATLINE: "РАВНА ЛИНИЈА",
  "Unknown project": "Непознат пројекат",
  Approvals: "Одобрења",
  Secrets: "Тајне",
  Questions: "Питања",
  Stalled: "Заглављено",
  "WORKTREE PERIMETER": "ПЕРИМЕТАР РАДНОГ СТАБЛА",
  "MAIN CHECKOUT BREACH": "ПРОБОЈ У ГЛАВНУ РАДНУ КОПИЈУ",
  "FULL ACCESS BREACH": "ПРОБОЈ ПУНОГ ПРИСТУПА",
  "Approval details are not loaded yet. Decide it in the deck below.":
    "Детаљи одобрења још нису учитани. Одлучите у панелу испод.",
  "That approval is already resolved.": "То одобрење је већ решено.",
  "Escalated request (full access or push hook). Decide it in the deck below.":
    "Ескалирани захтев (пун приступ или push хук). Одлучите у панелу испод.",
  "An option carries a warning. Decide it in the deck below.":
    "Једна опција носи упозорење. Одлучите у панелу испод.",
  "This request has no single-turn approve option. Decide it in the deck below.":
    "Овај захтев нема опцију одобрења за један потез. Одлучите у панелу испод.",
  "This kind of request needs a full review. Decide it in the deck below.":
    "Ова врста захтева тражи потпун преглед. Одлучите о њему у панелу испод.",
  "A and D strike only while the deck below shows this exact request alone. Expand the deck or switch it to Single.":
    "A и D делују само док панел испод приказује искључиво овај захтев. Проширите панел или га пребаците на „Појединачно”.",
  "{title} already settled. Nothing to steer.":
    "Место {title} је већ завршило. Нема шта да се усмери.",
  "{title} has no live run to steer. Use Resume to start a new turn.":
    "Место {title} нема активно извршавање за усмеравање. Употребите „Настави рад” за нови потез.",
  "{title} moved to another run since it flatlined. Review it again.":
    "Место {title} је прешло на друго извршавање откако је утихнуло. Прегледајте га поново.",
  "{title} is waiting on background work or another thread now.":
    "Место {title} сада чека позадински рад или другу нит.",
  "The request you opened was already resolved.": "Захтев који сте отворили је већ решен.",
  "{failed} of {total} denials failed.": "Неуспешна одбијања: {failed} од {total}.",
  "{failed} of {total} approvals failed.": "Неуспешна одобрења: {failed} од {total}.",
  "That card is not in the triage queue. Open it in Synapse to resolve it.":
    "Та картица није у реду за тријажу. Отворите је у Синапси да бисте је решили.",
  "Provider-native seats can only be stopped from the cockpit.":
    "Изворна места провајдера могу се само зауставити из кокпита.",
  "Stop sent to {title}.": "Заустављање послато месту {title}.",
  "Asked {title} for status.": "Место {title} је упитано за статус.",
  "Resumed {title}.": "Рад места {title} је настављен.",
  "INBOX ZERO · ALL FLEET SIGNALS CLEAR": "САНДУЧЕ ПРАЗНО · СВИ СИГНАЛИ ФЛОТЕ ЧИСТИ",
  "No approvals, secrets, questions or paused seats are waiting on you.":
    "Ниједно одобрење, тајна, питање ни паузирано место не чека на вас.",
  "Return to Constellation": "Назад на Сазвежђе",
  "Return to interrupted work": "Настави прекинути рад",
  "Return to Synapse": "Назад на Синапсу",
  "CONFIRM APPROVE {count}": "ПОТВРДИ ОДОБРЕЊЕ {count}",
  "APPROVE {count}": "ОДОБРИ {count}",
  "Priority queue": "Ред приоритета",
  pending: "на чекању",
  "across {count} projects": {
    one: "у {count} пројекту",
    few: "у {count} пројекта",
    other: "у {count} пројеката",
  },
  "Triage filters": "Филтери тријаже",
  "Batch strikes": "Групне радње",
  "{count} similar {prefix} commands to review": {
    one: "{count} слична команда {prefix} за преглед",
    few: "{count} сличне команде {prefix} за преглед",
    other: "{count} сличних команди {prefix} за преглед",
  },
  "Select {command} from {seat} for review": "Изабери {command} из места {seat} за преглед",
  "main checkout": "главна радна копија",
  "Commands differ. Review each, select it, then approve the selection.":
    "Команде се разликују. Прегледајте сваку, изаберите је, па одобрите избор.",
  "▣ {count} SELECTED": "▣ ИЗАБРАНО: {count}",
  "{count} held for the deck": "задржано за панел: {count}",
  "{label}: selected approvals": "{label}: изабрана одобрења",
  "DENY {count}: selected approvals": "ОДБИЈ {count}: изабрана одобрења",
  "DENY {count}": "ОДБИЈ {count}",
  "Attention items": "Ставке које траже пажњу",
  "Nothing pending in this filter.": "У овом филтеру ништа не чека.",
  "Select {label} for a batch strike": "Изабери {label} за групну радњу",
  Current: "Тренутно",
  "J/K Navigate · 1-9 Jump · Esc Return": "J/K Кретање · 1-9 Скок · Esc Назад",
  "A Approve · D Deny · X Select · ⇧S Steer · ⇧K Stop · ⇧R Resume":
    "A Одобри · D Одбиј · X Изабери · ⇧S Усмери · ⇧K Заустави · ⇧R Настави рад",
  "Deep context stage": "Детаљни контекст",
  Provenance: "Порекло",
  "Open in Synapse": "Отвори у Синапси",
  "Blast radius": "Радијус утицаја",
  Scope: "Опсег",
  Origin: "Извор",
  Policy: "Политика",
  "Zero-leak secret vault": "Сеф тајни без цурења",
  "ZERO-LEAK SECRET VAULT": "СЕФ ТАЈНИ БЕЗ ЦУРЕЊА",
  "Sealed below, the value is written to an owner-only file for the requesting thread and redacted from transcripts and events.":
    "Вредност запечаћена испод уписује се у фајл доступан само власнику, за нит која ју је затражила, и уклања се из транскрипата и догађаја.",
  "Resolution deck": "Панел за одлуку",
  "Live resolution deck": "Панел за одлуку уживо",
  "Decides for": "Одлучује за",
  "Hydrating thread context…": "Учитавање контекста нити…",
  "Pick another filter to see pending items.": "Изаберите други филтер да видите ставке на чекању.",
  "{duration} silent": "{duration} без активности",
  "Flatline seat": "Место без активности",
  "FLATLINE {duration}": "РАВНА ЛИНИЈА {duration}",
  "{title} activity tape": "Трака активности: {title}",
  "No turn activity for {duration}. The seat is not waiting on background tasks or another thread, so it may be hung.":
    "Нема активности потеза већ {duration}. Место не чека позадинске задатке ни другу нит, па је можда заглављено.",
  "Acts on": "Делује на",
  "Operator recovery": "Оператерски опоравак",
  'Steer "{text}"': "Усмери „{text}”",
  "Continue the stopped run without adding a message":
    "Настави заустављени рад без додавања поруке",
  Resume: "Настави рад",
  "SELECTION REQUIRED": "ПОТРЕБАН ИЗБОР",
  "The selected request is no longer available in this conversation. Check the queue for updates.":
    "Изабрани захтев више није доступан у овом разговору. Проверите измене у реду.",
  "The selected request is no longer pending.": "Изабрани захтев више није на чекању.",
  "The selected request changed.": "Изабрани захтев се променио.",
  "A successor is not selected automatically. Choose a request from the queue before approving, denying or recovering.":
    "Следећи захтев се не бира аутоматски. Изаберите захтев из реда пре одобравања, одбијања или опоравка.",
  "One-key decisions and the resolution deck are paused until you review and select a request.":
    "Одлуке једним тастером и панел за одлуку су паузирани док не прегледате и не изаберете захтев.",
  "Previous request": "Претходни захтев",
  "Next in queue": "Следеће у реду",
  "Select next request": "Изабери следећи захтев",
  "Review updated request": "Прегледај измењени захтев",
  "Or press J, K or 1-9, or click any queue card.":
    "Или притисните J, K или 1-9, или кликните на било коју картицу у реду.",
  "Select a request before pressing A, D, X or recovery keys":
    "Изаберите захтев пре притиска на A, D, X или тастере опоравка",
  "The previous request is no longer pending. Select a request before deciding.":
    "Претходни захтев више није на чекању. Изаберите захтев пре одлуке.",
  "The selected request changed. Review and select it before deciding.":
    "Изабрани захтев се променио. Прегледајте га и изаберите пре одлуке.",
  "That request is no longer pending or changed. Review the queue before deciding.":
    "Тај захтев више није на чекању или се променио. Прегледајте ред пре одлуке.",
  "That stalled seat is no longer live or changed. Review the queue before recovering.":
    "То заглављено место више није активно или се променило. Прегледајте ред пре опоравка.",

  // Blast radius, tray provenance and seat wait states
  "MAIN CHECKOUT": "ГЛАВНА РАДНА КОПИЈА",
  "ISOLATED WORKTREE": "ИЗОЛОВАНО РАДНО СТАБЛО",
  "Primary workspace checkout": "Главна радна копија пројекта",
  "SUBAGENT SEAT": "МЕСТО ПОДАГЕНТА",
  "ROOT ORCHESTRATOR": "КОРЕНСКИ ОРКЕСТРАТОР",
  ROOT: "КОРЕН",
  "RUNS IN MAIN CHECKOUT": "РАДИ У ГЛАВНОЈ РАДНОЈ КОПИЈИ",
  "RUNS IN ISOLATED WORKTREE": "РАДИ У ИЗОЛОВАНОМ РАДНОМ СТАБЛУ",
  "0600 TMPFS · ZERO-LEAK": "0600 TMPFS · БЕЗ ЦУРЕЊА",
  "The value is sealed into an owner-only tmpfs file for this thread and never enters transcripts, events or logs.":
    "Вредност се печати у tmpfs фајл доступан само власнику, за ову нит, и никад не улази у транскрипте, догађаје ни логове.",
  "DELIVERY: 0600 TMPFS FILE": "ИСПОРУКА: 0600 TMPFS ФАЈЛ",
  "REDACTED FROM LOGS & EVENTS": "УКЛОЊЕНО ИЗ ЛОГОВА И ДОГАЂАЈА",
  "THREAD-BOUND HMAC": "HMAC ВЕЗАН ЗА НИТ",
  "SUPERVISED GATE": "НАДЗИРАНА КАПИЈА",
  "The agent is blocked until you approve or deny. Runtime mode: {mode}.":
    "Агент је блокиран док не одобрите или одбијете. Режим извршавања: {mode}.",
  "AGENT BLOCKED UNTIL DECISION": "АГЕНТ БЛОКИРАН ДО ОДЛУКЕ",
  "RUNTIME: {mode}": "РЕЖИМ: {mode}",
  "OPERATOR CLARIFICATION": "ПОЈАШЊЕЊЕ ОПЕРАТЕРА",
  "The agent is waiting on your answer before it continues this turn.":
    "Агент чека ваш одговор пре него што настави овај потез.",
  "AGENT BLOCKED UNTIL ANSWER": "АГЕНТ БЛОКИРАН ДО ОДГОВОРА",
  "REPLY ROUTED TO THIS THREAD": "ОДГОВОР ИДЕ У ОВУ НИТ",
  "TURN / SEAT LIMIT": "ОГРАНИЧЕЊЕ ПОТЕЗА / МЕСТА",
  "The delegated seat stopped at its turn or seat budget. Continue it or let it settle.":
    "Делегирано место се зауставило на ограничењу потеза или места. Наставите га или га пустите да заврши.",
  "SEAT HALTED UNTIL CONTINUED": "МЕСТО ЗАУСТАВЉЕНО ДО НАСТАВКА",
  "PARTIAL SUMMARY PRESERVED": "ДЕЛИМИЧАН РЕЗИМЕ САЧУВАН",
  "OPERATOR QUEUE": "РЕД ОПЕРАТЕРА",
  "More actions wait in this thread. Open it to resolve them in order.":
    "Још радњи чека у овој нити. Отворите је да их решите редом.",
  "▣ {count}× EXEC · IDENTICAL": "▣ {count}× ИЗВРШАВАЊЕ · ИДЕНТИЧНО",
  "◇ {count} SIMILAR · {prefix} … · {distinct} DISTINCT":
    "◇ СЛИЧНО: {count} · {prefix} … · РАЗЛИЧИТО: {distinct}",
  "⧗ WAITING · {count} BG TASK": backgroundTaskCount,
  "⧗ WAITING · {count} BG TASKS": backgroundTaskCount,
  "⧗ THREAD WAIT": "⧗ ЧЕКА НИТ",
  "{minutes}m": "{minutes}м",
  "{hours}h {minutes}m": "{hours}ч {minutes}м",
} satisfies Messages;
