import type { Messages } from "../index.ts";

const ALLOWANCE_EXHAUSTED_COUNT = {
  one: "{count} квота исцрпљена",
  few: "{count} квоте исцрпљене",
  other: "{count} квота исцрпљено",
};

const REFRESH_FAILED_COUNT = {
  one: "{count} освежавање неуспешно",
  few: "{count} освежавања неуспешна",
  other: "{count} освежавања неуспешно",
};

const SEAT_COUNT = {
  one: "{count} место",
  few: "{count} места",
  other: "{count} места",
};

const SLOT_COUNT = {
  one: "{count} слот",
  few: "{count} слота",
  other: "{count} слотова",
};

const ROOT_COUNT = {
  one: "{count} корен",
  few: "{count} корена",
  other: "{count} корена",
};

const THREAD_COUNT = {
  one: "{count} нит",
  few: "{count} нити",
  other: "{count} нити",
};

const LIMITED_ROOT_COUNT = {
  one: "{count} ограничен корен",
  few: "{count} ограничена корена",
  other: "{count} ограничених корена",
};

const PLANNED_SEAT_COUNT = {
  one: "{count} планирано место",
  few: "{count} планирана места",
  other: "{count} планираних места",
};

const SAVED_ROSTER_COUNT = {
  one: "{count} сачуван састав",
  few: "{count} сачувана састава",
  other: "{count} сачуваних састава",
};

const CHECK_ITEM_COUNT = {
  one: "Проверите {count} ставку",
  few: "Проверите {count} ставке",
  other: "Проверите {count} ставки",
};

const CAPACITY_ALERTS = {
  one: "{count} упозорење о капацитету",
  few: "{count} упозорења о капацитету",
  other: "{count} упозорења о капацитету",
};

const ISSUE_COUNT = {
  one: "{count} проблем",
  few: "{count} проблема",
  other: "{count} проблема",
};

const MODEL_REFRESH_FAILED = {
  one: "{count} освежавање модела није успело",
  few: "{count} освежавања модела нису успела",
  other: "{count} освежавања модела није успело",
};

const BRIDGE_ELIGIBLE_SEAT = {
  one: "{count} место апликације може да шаље пренос",
  few: "{count} места апликације могу да шаљу пренос",
  other: "{count} места апликације може да шаље пренос",
};

const REQUEST_ELSEWHERE = {
  one: "{count} захтев у другим пројектима · прикажи све",
  few: "{count} захтева у другим пројектима · прикажи све",
  other: "{count} захтева у другим пројектима · прикажи све",
};

const UNREPORTED_LIVE_SEAT = {
  one: "Још {count} активно место није учитано, па његов провајдер није познат.",
  few: "Још {count} активна места нису учитана, па њихов провајдер није познат.",
  other: "Још {count} активних места није учитано, па њихов провајдер није познат.",
};

export default {
  // Capacity posture, active-row scales, prepaid states, and next steps
  "{connected} / {total} connected": "{connected} / {total} повезано",
  "{count} allowance exhausted": ALLOWANCE_EXHAUSTED_COUNT,
  "{count} allowances exhausted": ALLOWANCE_EXHAUSTED_COUNT,
  "{count} refresh failed": REFRESH_FAILED_COUNT,
  "{count} refreshes failed": REFRESH_FAILED_COUNT,
  "Cannot run as planned": "Није спремно по плану",
  "Can run this roster": "Може да покрене састав",
  "5 hours": "5 сати",
  "Resets now": "Ресетује се сада",
  "Resets in {time}": "Ресетује се за {time}",
  stale: "застарело",
  "stale · {age}": "застарело · {age}",
  "USD balance": "USD стање",
  "Today, estimated": "Данас, процена",
  "Top-up": "Допуна",
  "Top-up detected": "Уочена допуна",
  "No daily reading": "Нема дневног очитавања",
  exhausted: "исцрпљено",
  "other family": "друга породица",
  tighter: "строжа",
  "Balance {amount} · Top-up detected": "Стање {amount} · Уочена допуна",
  "Balance {amount} · No daily reading": "Стање {amount} · Нема дневног очитавања",
  "{count} live": "{count} уживо",
  "Model family · {family}": "Породица модела · {family}",
  "No allowance window matches model {model}.": "Ниједан прозор квоте не одговара моделу {model}.",
  "Quota refresh failed: {reason}": "Освежавање квоте није успело: {reason}",
  "Allowance exhausted": "Квота исцрпљена",
  "Stale reading": "Застарело очитавање",
  "Driver {driver} has {count} configured instances; target by instance ID to avoid ambiguity.":
    "Драјвер {driver} има {count} подешених инстанци; изаберите ID инстанце да избегнете нејасноћу.",
  "Next step": "Следећи корак",
  "Applicable allowance": "Примењива квота",
  "Show all projects": "Прикажи све пројекте",
  "{provider} {window} allowance is exhausted": "Квота за {provider} ({window}) је исцрпљена",
  "{provider} quota refresh failed": "Освежавање квоте за {provider} није успело",
  "{provider} model refresh failed": "Освежавање модела за {provider} није успело",
  "{provider} balance is unavailable": "Стање за {provider} није доступно",
  "{provider} USD balance is exhausted": "USD стање за {provider} је исцрпљено",
  "{provider} balance refresh failed": "Освежавање стања за {provider} није успело",
  "Configure instance {instance} in Provider settings or reassign affected seats.":
    "Подесите инстанцу {instance} у Подешавањима провајдера или преусмерите обухваћена места.",
  "Assign an exact provider instance ID in the roster or launch settings so seats map unambiguously.":
    "Доделите тачан ID инстанце провајдера у саставу или подешавањима покретања да би се места недвосмислено мапирала.",
  "These seats inherit the launching thread's provider unless you target a specific instance.":
    "Ова места наслеђују провајдера покретачке нити осим ако не изаберете одређену инстанцу.",
  "Install, enable, or repair this provider in Provider settings and inspect Diagnostics.":
    "Инсталирајте, укључите или поправите овог провајдера у Подешавањима провајдера и проверите Дијагностику.",
  "Sign in to this provider in Provider settings before launching seats.":
    "Пријавите се на овог провајдера у Подешавањима провајдера пре покретања места.",
  "Retry Refresh All in Diagnostics or verify credentials in Provider settings.":
    "Покушајте Освежи све у Дијагностици или проверите акредитиве у Подешавањима провајдера.",
  "Check DeepSeek credentials in Provider settings or refresh Caelestia.":
    "Проверите DeepSeek акредитиве у Подешавањима провајдера или освежите Caelestia.",
  "Top up this DeepSeek account or pick another provider for planned seats.":
    "Допуните овај DeepSeek налог или изаберите другог провајдера за планирана места.",
  "A balance top-up reset today's baseline; daily spend resumes after the next day's samples.":
    "Допуна рачуна је ресетовала данашњу основу; дневна потрошња се наставља након очитавања следећег дана.",
  "Keep working normally; today's estimate appears after a second balance sample today.":
    "Наставите нормално са радом; данашња процена се појављује након другог данашњег очитавања стања.",
  "Wait for the reset, pick another provider for planned seats, or review failover in Provider settings.":
    "Сачекајте ресет, изаберите другог провајдера за планирана места или проверите пребацивање у Подешавањима провајдера.",
  "Wait for the local server to reconnect before relying on cached allowance readings.":
    "Сачекајте да се локални сервер поново повеже пре него што се ослоните на кеширана очитавања квоте.",
  "This reading is older than 6 hours. Run Refresh All in Diagnostics to verify current allowance.":
    "Ово очитавање је старије од 6 сати. Покрените Освежи све у Дијагностици да проверите тренутну квоту.",
  "This CLI does not report usage windows; monitor limits on the provider's own dashboard.":
    "Овај CLI не пријављује прозоре потрошње; пратите ограничења на контролној табли самог провајдера.",
  "No allowance window is reported yet. Run Refresh All in Diagnostics or check Provider settings.":
    "Ниједан прозор квоте још није пријављен. Покрените Освежи све у Дијагностици или проверите Подешавања провајдера.",
  "Switch project scope to All projects or open the thread list to load the owning root.":
    "Промените опсег пројекта на Сви пројекти или отворите листу нити да учитате матични корен.",

  // Sources, workload, and quota states
  Inherited: "Наслеђено",
  "Unknown provider": "Непознат провајдер",
  "Owner not loaded": "Власник није учитан",
  "Owner not resolved": "Власник није разрешен",
  Reported: "Пријављено",
  Limited: "Ограничено",
  limited: "ограничено",
  "Quota unknown": "Квота непозната",
  "Not authenticated": "Није пријављено",
  "Refresh failed": "Освежавање неуспешно",
  "Not reported by this CLI": "Овај CLI не пријављује квоту",

  // Server-defined quota window labels and durations
  "Gemini 5h": "Gemini 5ч",
  "Gemini weekly": "Gemini недељно",
  "Claude/GPT 5h": "Claude/GPT 5ч",
  "Claude/GPT weekly": "Claude/GPT недељно",
  "5h": "5ч",
  "7d": "7д",
  "30d": "30д",
  Session: "Сесија",
  Weekly: "Недељно",
  Monthly: "Месечно",
  "Monthly credit limit": "Месечни кредитни лимит",
  "Monthly spend": "Месечна потрошња",
  "Weekly · {scope}": "Недељно · {scope}",
  now: "сада",
  "<1m": "<1м",
  "{days}d {hours}h": "{days}д {hours}ч",
  "{days}d": "{days}д",
  "{hours}h {minutes}m": "{hours}ч {minutes}м",
  "{hours}h": "{hours}ч",
  "{minutes}m": "{minutes}м",
  "just now": "управо сада",
  "{count}m ago": "пре {count} мин",
  "{count}h ago": {
    one: "пре {count} сат",
    few: "пре {count} сата",
    other: "пре {count} сати",
  },
  "{count}d ago": {
    one: "пре {count} дан",
    few: "пре {count} дана",
    other: "пре {count} дана",
  },

  // Health, failover, connection, and dial copy
  "CLI OK": "CLI у реду",
  "Needs Auth": "Потребна пријава",
  Unavailable: "Недоступно",
  "Manual failover": "Ручно пребацивање",
  "Same-driver failover": "Пребацивање истог драјвера",
  "Cross-provider failover": "Пребацивање између провајдера",
  Live: "Уживо",
  Connecting: "Повезивање",
  Reconnecting: "Поновно повезивање",
  "Signed out": "Одјављено",
  Offline: "Ван мреже",
  Quota: "Квота",
  ready: "спремно",
  auth: "пријава",
  off: "искљ.",
  "{window} left": "{window} остало",
  "{percent}% of {window} quota remaining": "Преостало {percent}% квоте за {window}",
  "{status}, no quota window reported": "{status}, ниједан прозор квоте није пријављен",
  "{window} remaining": "Преостало за {window}",
  "{percent}% left": "преостало {percent}%",
  "{percent}% left · {window}": "преостало {percent}% · {window}",
  "No reset reported": "Ресет није пријављен",
  "{window} resets in now": "{window} се ресетује сада",
  "{window} resets in {time}": "{window} се ресетује за {time}",

  // Roster planning and warnings
  "Read only": "Само читање",
  "Inherited access": "Наслеђен приступ",
  auto: "аутоматски",
  "auto accept edits": "аутоматско прихватање измена",
  "approval required": "потребно одобрење",
  "Seat {index}": "Место {index}",
  "Default model": "Подразумевани модел",
  "{slot} inherits the launching thread's provider": "{slot} наслеђује провајдера покретачке нити",
  "{slot} targets {provider}, which is not configured": "{slot} циља {provider}, који није подешен",
  "{slot} names driver {driver} without a single matching instance":
    "{slot} наводи драјвер {driver} без једне одговарајуће инстанце",
  "{provider} does not list model {model}": "{provider} не садржи модел {model}",
  "{provider} is disabled": "{provider} је искључен",
  "{provider} is not installed": "{provider} није инсталиран",
  "{provider} is unavailable": "{provider} није доступан",
  "{provider} is unavailable: {reason}": "{provider} није доступан: {reason}",
  "{provider} reports an error": "{provider} пријављује грешку",
  "{provider} reports an error: {reason}": "{provider} пријављује грешку: {reason}",
  "{provider} is not authenticated": "{provider} није пријављен",
  "{provider} has {percent}% left in its {window} window":
    "{provider} има још {percent}% у прозору {window}",
  "{provider} has no reported quota": "{provider} нема пријављену квоту",
  "{slot} writes in a shared checkout": "{slot} уписује у заједничку радну копију",

  // Grid navigation, modes, headings, and totals
  "Neural grid": "Неуронска мрежа",
  "Project scope": "Опсег пројекта",
  "Grid mode": "Режим мреже",
  "Live load": "Оптерећење уживо",
  "Roster preview": "Преглед састава",
  ", unsaved roster edits": ", несачуване измене састава",
  "{scope} / Now": "{scope} / Сада",
  "{scope} / Roster preview": "{scope} / Преглед састава",
  "Provider load": "Оптерећење провајдера",
  "No roster selected": "Ниједан састав није изабран",
  draft: "нацрт",
  "{count} request in other projects · show all": REQUEST_ELSEWHERE,
  "{count} requests in other projects · show all": REQUEST_ELSEWHERE,
  Roots: "Корени",
  "Active seats": "Активна места",
  "Not loaded": "Није учитано",
  Unattributed: "Неприписано",
  Requests: "Захтеви",
  "Providers in use": "Провајдери у употреби",
  Seats: "Места",
  Parallel: "Паралелно",
  "First wave": "Први талас",
  Later: "Касније",
  Checks: "Провере",
  "Provider sources and live consumers": "Извори провајдера и активни потрошачи",
  "Planned roster distribution": "Планирана расподела састава",
  "{count} routed": {
    one: "{count} усмерен",
    few: "{count} усмерена",
    other: "{count} усмерених",
  },
  "{count} in plan": "{count} у плану",
  Routes: "Руте",
  "Planned seats": "Планирана места",
  Projects: "Пројекти",
  Roles: "Улоге",
  Standby: "У приправности",
  "{count} idle": {
    one: "{count} мирује",
    few: "{count} мирују",
    other: "{count} мирује",
  },
  "Not in this roster": "Није у овом саставу",
  "No provider attributed yet": "Још није приписан провајдер",
  "Nothing connected": "Ништа није повезано",
  Inspector: "Инспектор",
  "Select a provider or destination.": "Изаберите провајдера или одредиште.",

  // Empty and idle states
  "No provider CLIs reported": "Ниједан CLI провајдера није пријављен",
  "Scanning local CLIs": "Скенирање локалних CLI алата",
  "Install or enable a local CLI (Claude, Codex, Gemini, GLM) to light up the grid.":
    "Инсталирајте или укључите локални CLI (Claude, Codex, Gemini, GLM) да бисте активирали мрежу.",
  "Waiting for the local server to report provider health.":
    "Чекање да локални сервер пријави стање провајдера.",
  "Add a provider": "Додај провајдера",
  "No live load in {scope}": "Нема активног оптерећења у: {scope}",
  "Routes light up here when a root or seat starts. Every provider stands by below.":
    "Везе се приказују када се покрене главна нит или подагент. Доступни провајдери су испод.",
  "This roster plans no seats": "Састав још нема места",
  "Pick or create a roster to see how its seats would route.":
    "Изаберите или направите састав да бисте видели расподелу по провајдерима.",
  "Add a seat to route it to a provider.": "Додајте место да бисте га усмерили на провајдера.",

  // Ports, statuses, and counts
  "{count} seat": SEAT_COUNT,
  "{count} seats": SEAT_COUNT,
  "{count} slot": SLOT_COUNT,
  "{count} slots": SLOT_COUNT,
  "{count} root": ROOT_COUNT,
  "{count} roots": ROOT_COUNT,
  "{count} thread": THREAD_COUNT,
  "{count} threads": THREAD_COUNT,
  "{count} limited root": LIMITED_ROOT_COUNT,
  "{count} limited roots": LIMITED_ROOT_COUNT,
  "{count} planned seat": PLANNED_SEAT_COUNT,
  "{count} planned seats": PLANNED_SEAT_COUNT,
  "{share} of {count} seat": "{share} од {count} места",
  "{share} of {count} seats": "{share} од {count} места",
  root: "корен",
  "{count} active": {
    one: "{count} активно",
    few: "{count} активна",
    other: "{count} активних",
  },
  "{count} paused": {
    one: "{count} паузирано",
    few: "{count} паузирана",
    other: "{count} паузираних",
  },
  "{count} not loaded": {
    one: "{count} није учитано",
    few: "{count} нису учитана",
    other: "{count} није учитано",
  },
  "{count} pending": "{count} на чекању",
  "{count} limited": {
    one: "{count} ограничен",
    few: "{count} ограничена",
    other: "{count} ограничених",
  },
  "{source}, {status}, {load}": "{source}, {status}, {load}",
  "not configured": "није подешено",
  "attribution unknown": "приписивање непознато",
  "Not configured": "Није подешено",
  "Thread default": "Подразумевано за нит",
  "Attribution unknown": "Приписивање непознато",
  "Not in plan": "Није у плану",
  "was {count}": "раније {count}",
  "{mode} · hand off on HTTP 429 quota exhaustion":
    "{mode} · пребацивање при исцрпљивању квоте (HTTP 429)",
  "on 429": "код 429",
  "Model refresh failed: {reason}": "Освежавање модела није успело: {reason}",
  "refresh failed": "освежавање неуспешно",
  Worktree: "Радно стабло",
  "Own worktree": "Сопствено радно стабло",
  "Shared checkout": "Заједничка радна копија",
  "Default isolation": "Подразумевана изолација",
  check: "провера",
  paused: "паузирано",
  inferred: "претпостављено",
  "{title} · owner not loaded, so it cannot be opened":
    "{title} · власник није учитан, па се не може отворити",
  "Open {title} in Synapse": "Отвори {title} у Синапси",

  // Inspectors and consumer index
  "Quota remaining": "Преостала квота",
  Attribution: "Приписивање",
  "Not authenticated. Sign in before adding seats.":
    "Нисте пријављени. Пријавите се пре додавања места.",
  "Quota refresh failed. No window to show.":
    "Освежавање квоте није успело. Нема прозора за приказ.",
  "This CLI does not report quota windows.": "Овај CLI не пријављује прозоре квоте.",
  "Quota unreported. Check the provider before adding seats.":
    "Квота није пријављена. Проверите провајдера пре додавања места.",
  "Last known value · connection {state}": "Последња позната вредност · веза: {state}",
  "Checked {age} · {source}": "Проверено {age} · {source}",
  "at an unknown time": "у непознато време",
  "provider report": "извештај провајдера",
  "latest refresh failed": "последње освежавање није успело",
  "Policy · {mode}": "Политика · {mode}",
  Primary: "Примарни",
  "Failover {rank}": "Резерва {rank}",
  "not in the chain": "није у ланцу",
  "order {order}": "редослед {order}",
  "Seats report instance {instance}, which no configured provider matches.":
    "Места пријављују инстанцу {instance}, која не одговара ниједном подешеном провајдеру.",
  "Seats reported a driver without exactly one matching instance, so their provider is unknown.":
    "Места су пријавила драјвер без тачно једне одговарајуће инстанце, па њихов провајдер није познат.",
  "Affected threads": "Обухваћене нити",
  "No live work on this provider.": "Нема активног рада на овом провајдеру.",
  "Provider settings": "Подешавања провајдера",
  "Project · {project}": "Пројекат · {project}",
  "Provider allocation": "Расподела по провајдерима",
  "{count} more live seat not loaded yet, so its provider is unknown.": UNREPORTED_LIVE_SEAT,
  "{count} more live seats not loaded yet, so their provider is unknown.": UNREPORTED_LIVE_SEAT,
  "Reported by a thread whose root is not loaded. It is not attached to a guessed root.":
    "Пријављено из нити чији корен није учитан. Није везано за претпостављени корен.",
  Recovery: "Опоравак",
  "Quota limit": "Ограничење квоте",
  "Loading switch options": "Учитавање опција за пребацивање",
  "All live threads · {count}": "Све активне нити · {count}",
  "Role · {access}": "Улога · {access}",
  "Inherited from the launching thread (unresolved)": "Наслеђено од покретачке нити (неразрешено)",
  "{provider} (inferred from driver)": "{provider} (претпостављено из драјвера)",
  "not listed": "није на листи",
  unverified: "непроверено",
  Order: "Редослед",
  "Seat {position}": "Место {position}",
  "Seats {first}–{last}": "Места {first}–{last}",
  "first wave": "први талас",
  later: "касније",
  "{first} first wave, {later} later": "{first} у првом таласу, {later} касније",
  Target: "Циљ",
  "Current load · {roots} · {seats}": "Тренутно оптерећење · {roots} · {seats}",
  "Planned roles": "Планиране улоге",
  "This roster plans no seats here.": "Састав још нема места овде.",

  // Live roster box and readiness
  "Unsaved roster edits": "Несачуване измене састава",
  "Plan the next wave": "Планирајте следећи талас",
  "Your local roster draft is kept. Return to the preview to save or discard it.":
    "Ваш локални нацрт састава је сачуван. Вратите се у преглед да га сачувате или одбаците.",
  "See how a roster would distribute its seats before starting a draft.":
    "Погледајте како би састав распоредио места пре покретања нацрта.",
  "Resume roster edits": "Настави уређивање састава",
  "Preview roster": "Прегледај састав",
  "Check {count} item": CHECK_ITEM_COUNT,
  "Check {count} items": CHECK_ITEM_COUNT,
  "Ready for a draft": "Спремно за нацрт",
  "Draft changes": "Измене нацрта",
  "No seats have launched. A forecast cannot promise capacity.":
    "Агенти још нису покренути. Доступност провајдера може да се промени.",

  // Roster architect panel
  "Wake when all settle": "Јави када сви заврше",
  "Wake after each seat": "Јави када сваки агент заврши",
  "Wake on first failure": "Јави при првој грешци",
  "Add a keyword so the composer can match this roster":
    "Додајте кључну реч да би поље за поруку могло да препозна овај састав",
  "A local roster with this ID overrides this definition":
    "Локални састав са овим ID-јем замењује ову дефиницију",
  "Save or discard the roster edits first": "Прво сачувајте или одбаците измене састава",
  '"{keyword}" resolves to {roster} in this project':
    "„{keyword}” одговара саставу {roster} у овом пројекту",
  '"{keyword}" resolves to another roster in this project':
    "„{keyword}” одговара другом саставу у овом пројекту",
  "Wave spec": "Спецификација таласа",
  "{seats} · {slots}": "{seats} · {slots}",
  "Parallel · {parallel} · {wakePolicy}": "Паралелно · {parallel} · {wakePolicy}",
  all: "све",
  "Defined in {project} hobotnica.json (read-only)":
    "Дефинисано у {project} hobotnica.json (само за читање)",
  "hobotnica.json · read-only": "hobotnica.json · само за читање",
  "Shadowed by local roster": "Замењено локалним саставом",
  'Start a mission draft tagged "{keyword}"': "Покрени нацрт задатка са ознаком „{keyword}”",
  "Use in draft": "Употреби у нацрту",
  "Edit Roster": "Уреди састав",
  "Copy into a local roster with the same ID, which then overrides this one":
    "Копирај у локални састав са истим ID-јем, који затим замењује овај",
  "Override locally": "Замени локално",
  "Roster architect": "Уређивач састава",
  "{count} saved roster": SAVED_ROSTER_COUNT,
  "{count} saved rosters": SAVED_ROSTER_COUNT,
  "{count} from hobotnica.json": "{count} из hobotnica.json",
  "New Roster": "Нови састав",
  "Manage in Settings": "Управљај у Подешавањима",
  "Saved rosters": "Сачувани састави",
  "{project} · hobotnica.json (read-only)": "{project} · hobotnica.json (само за читање)",
  edited: "измењено",
  shadowed: "замењено",
  "No rosters yet": "Још нема састава",
  "A roster names a set of provider seats. Mention one of its keywords and the orchestrating agent can fan a wave out across them.":
    "Састав дефинише скуп места по провајдерима. Помените једну од његових кључних речи и оркестрациони агент може да покрене талас преко њих.",
  "Create First Roster": "Направи први састав",
  "New roster": "Нови састав",
  "New roster · {name}": "Нови састав · {name}",
  "Editing {name}": "Уређивање: {name}",
  "Saving...": "Чување...",
  "Save roster": "Сачувај састав",
  "Local draft. The route preview shows it; nothing is saved or launched until you save.":
    "Локални нацрт. Преглед рута га приказује; ништа се не чува нити покреће док не сачувате.",
  "Discard unsaved roster edits": "Одбаци несачуване измене састава",
  "Discard unsaved roster edits?": "Одбацити несачуване измене састава?",
  "Keep editing": "Настави уређивање",
  Discard: "Одбаци",

  // Diagnostics drawer
  Diagnostics: "Дијагностика",
  "Show Diagnostics for {instance}": "Прикажи дијагностику за {instance}",
  "Check capacity": "Проверите капацитет",
  "Limits & routing": "Ограничења и усмеравање",
  "No reported issues": "Нема пријављених проблема",
  "{count} issue": ISSUE_COUNT,
  "{count} issues": ISSUE_COUNT,
  "Provider health": "Здравље провајдера",
  "{count} model refresh failed": MODEL_REFRESH_FAILED,
  "{count} model refreshes failed": MODEL_REFRESH_FAILED,
  "Refreshing...": "Освежавање...",
  "Refresh All": "Освежи све",
  "Configure Providers": "Подеси провајдере",
  "Local runtime guard": "Заштита локалног окружења",
  "LOCAL RUNTIME GUARD": "ЗАШТИТА ЛОКАЛНОГ ОКРУЖЕЊА",
  ENDPOINT: "КРАЈЊА ТАЧКА",
  "Auth policy · {policy}": "Политика пријаве · {policy}",
  "Auth policy pending": "Политика пријаве на чекању",
  "OUTBOUND POLICY": "ИЗЛАЗНА ПОЛИТИКА",
  "Enforced by source tests at build time. This view does not measure traffic.":
    "Обезбеђено тестовима изворног кода при изградњи. Овај приказ не мери саобраћај.",
  "Policy · no telemetry or update calls": "Политика · без телеметрије и провера ажурирања",
  "STATE ISOLATION": "ИЗОЛАЦИЈА СТАЊА",
  "The server, launcher and installer refuse paths inside ~/.t3.":
    "Сервер, покретач и инсталатер одбијају путање унутар ~/.t3.",
  "Policy · separate from stock ~/.t3": "Политика · одвојено од подразумеваног ~/.t3",
  "MCP AUTH": "MCP ПРИЈАВА",
  "Policy · per-thread bearer, subagent ceiling":
    "Политика · посебан токен по нити, ограничење подагената",
  "CLAUDEVILLE BRIDGE": "CLAUDEVILLE МОСТ",
  "{count} app-owned seat eligible to stream": BRIDGE_ELIGIBLE_SEAT,
  "{count} app-owned seats eligible to stream": BRIDGE_ELIGIBLE_SEAT,
  "Awaiting server config": "Чекање конфигурације сервера",
  "Loopback relay · Wayland presence on": "Локални релеј · Wayland присуство укључено",
  "Loopback relay · Wayland presence off": "Локални релеј · Wayland присуство искључено",
  Bridge: "Мост",
  "Service release": "Издање сервиса",
  "Version pending": "Верзија на чекању",
  "Update staged": "Ажурирање припремљено",
  "A newer cockpit bundle is live on the server": "Новија верзија интерфејса је активна на серверу",
  "Reload for new bundle": "Поново учитај нову верзију",
  "Build info not reported yet": "Подаци о издању још нису пријављени",
  "systemd --user service": "systemd --user сервис",
  "Manual or dev run": "Ручно или развојно покретање",
  Measured: "Мерено",
  Policy: "Политика",
  "Live probes": "Мерења уживо",
  "Enforced policies": "Примењене политике",
  "Cockpit build": "Интерфејс",
  "Server build": "Сервер",
  "Bundle stale": "Стара верзија",
  "No providers reported yet": "Ниједан провајдер још није пријављен",
  "{ready} of {total} providers ready": "{ready} од {total} провајдера спремно",
  "DRAIN STATE": "ПРАЖЊЕЊЕ СЕРВЕРА",
  "Draining · {count} active": "Пражњење · {count} активно",
  "EVENT LOOP": "ПЕТЉА ДОГАЂАЈА",
  "{duration}ms stall · {cpus} CPU": "{duration}ms застој · {cpus} CPU",
  "Bundle {bundle} → Server {live}": "Пакет {bundle} → Сервер {live}",
  "Staged {sha}": "Припремљено {sha}",
  "Local tracing on": "Локално праћење укључено",
  "Local tracing off": "Локално праћење искључено",
  "OTLP active": "OTLP активан",
  "Balance {amount}": "Стање {amount}",
  "{amount} · ~{spent} today": "{amount} · данас ~{spent}",
  "Balance unavailable": "Стање није доступно",
  Balance: "Стање",
  "Spent today": "Потрошено данас",
  Estimate: "Процена",
  "Top-up detected. Today's spend cannot be estimated.":
    "Уочена је допуна рачуна. Данашњу потрошњу није могуће проценити.",
  "Based on balance changes since the first sample today.":
    "На основу промене стања од првог данашњег очитавања.",
  "Waiting for comparable readings today.": "Чекају се упоредива данашња очитавања.",
  "API account": "API налог",

  // Roster alternatives
  "{warning}. Compare alternatives for {slot}": "{warning}. Упоредите алтернативе за {slot}",
  "Compare alternatives": "Упореди алтернативе",
  "Close comparison": "Затвори поређење",
  "Planned seat to compare": "Планирано место за поређење",
  "Selected seat is no longer in this roster.": "Изабрано место више није у овом саставу.",
  "Current assignment": "Тренутна додела",
  Current: "Тренутно",
  "Eligible alternatives": "Погодне алтернативе",
  "No eligible providers connected right now.": "Тренутно нема повезаних погодних провајдера.",
  "Unavailable providers": "Недоступни провајдери",
  "Connected · {ready}/{total}": "Повезано · {ready}/{total}",
  Exhausted: "Исцрпљено",
  Stale: "Застарело",
  "Quota refresh failed": "Освежавање квоте неуспешно",
  "Zero balance": "Нулто стање",
  "No daily reading yet": "Још нема дневног очитавања",
  "~{spent} today": "~{spent} данас",
  "Family · {family}": "Породица · {family}",
  "Not installed": "Није инсталиран",
  "Provider error": "Грешка провајдера",
  "Enable in Provider settings": "Укључите у подешавањима провајдера",
  "Install CLI or configure in Provider settings":
    "Инсталирајте CLI или подесите у подешавањима провајдера",
  "Sign in before assigning seats": "Пријавите се пре доделе места",
  "Check Diagnostics or Provider settings": "Проверите Дијагностику или подешавања провајдера",
  "Choose an eligible provider above to preview the change.":
    "Изаберите погодног провајдера изнад да бисте прегледали измену.",
  "Staged preview": "Преглед измене",
  "Provider default": "Подразумевано за провајдера",
  "Candidate model": "Модел кандидата",
  "Seat scope": "Опсег места",
  "1 seat (split from ×{count})": "1 место (издвојено из ×{count})",
  "All {count} seats in slot": "Свих {count} места у слоту",
  "Splits 1 seat from this group and leaves {remaining} on {provider}.":
    "Издваја 1 место из ове групе и оставља {remaining} на {provider}.",
  "Moves all {count} seats in this slot.": "Премешта свих {count} места у овом слоту.",
  "Model kept: {model}": "Модел задржан: {model}",
  "Model selected: {model}": "Изабран модел: {model}",
  "Model unavailable: {model}": "Модел недоступан: {model}",
  "{model} (unavailable)": "{model} (недоступно)",
  "Model {model} is no longer listed for {provider}. Choose an available model or provider default.":
    "Модел {model} више није на листи за {provider}. Изаберите доступан модел или подразумевани за провајдера.",
  "Model reset to provider default": "Модел враћен на подразумевани за провајдера",
  "Options kept: {options}": "Опције задржане: {options}",
  "Options mapped: {options}": "Опције пренете: {options}",
  "Incompatible options cleared: {options}": "Некомпатибилне опције уклоњене: {options}",
  "Preserved: {details}": "Сачувано: {details}",
  "Readiness · {before} → {after}": "Спремност · {before} → {after}",
  "Same target as current slot": "Исти циљ као тренутни слот",
  "Apply to draft": "Примени на нацрт",
  "Create local override draft": "Направи локални нацрт замене",
  "Applies to your unsaved draft only. Save remains separate.":
    "Примењује се само на несачувани нацрт. Чување остаје одвојено.",
  "Creates an unsaved local override draft. hobotnica.json stays read-only.":
    "Прави несачувани локални нацрт замене. hobotnica.json остаје само за читање.",
  "A local roster already overrides this hobotnica.json definition. Switch to it to apply edits.":
    "Локални састав већ замењује ову дефиницију из hobotnica.json. Пребаците се на њега да бисте применили измене.",
  "Switch to local roster": "Пребаци на локални састав",
  "Cached readings are informational and never change routing, guarantee capacity or redirect a running agent.":
    "Кеширана очитавања су информативна и никада не мењају рутирање, не гарантују капацитет нити преусмеравају активног агента.",
  "Allowance exhausted. Wait for reset or pick another provider.":
    "Квота је исцрпљена. Сачекајте ресет или изаберите другог провајдера.",
  "No changes to provider counts.": "Нема промена у броју места по провајдерима.",
  "Brief kept": "Упутство сачувано",
  "Schema kept": "Шема сачувана",
  "Links OK": "Везе у реду",
  "{count} capacity alert": CAPACITY_ALERTS,
  "{count} capacity alerts": CAPACITY_ALERTS,
  "Balance empty": "Стање испражњено",
  "Low quota": "Ниска квота",
  "Quota probe failed": "Провера квоте неуспешна",
  "dashboard cache": "кеш контролне табле",
  "Checked {age}": "Проверено {age}",
  Connection: "Веза",
  Limits: "Ограничења",
  "Open {name} in Connections": "Отвори {name} у Везама",
  "Open {name} in Limits & routing": "Отвори {name} у Ограничењима и усмеравању",
} satisfies Messages;
