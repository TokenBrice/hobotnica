import type { Messages } from "../index.ts";

const PROJECT_COUNT = {
  one: "{count} пројекат",
  few: "{count} пројекта",
  other: "{count} пројеката",
};
const THREAD_COUNT = {
  one: "{count} нит",
  few: "{count} нити",
  other: "{count} нити",
};
const SEAT_COUNT = {
  one: "{count} место",
  few: "{count} места",
  other: "{count} места",
};
const MISSION_COUNT = {
  one: "{count} мисија",
  few: "{count} мисије",
  other: "{count} мисија",
};
const MORE_SEAT_IN_THREAD = {
  one: "још {count} место у нити {title}",
  few: "још {count} места у нити {title}",
  other: "још {count} места у нити {title}",
};
const MORE_THREAD_COUNT = {
  one: "још {count} нит",
  few: "још {count} нити",
  other: "још {count} нити",
};
const EDITOR_COUNT = {
  one: "{count} агент",
  few: "{count} агента",
  other: "{count} агената",
};
const RECORDED_SAMPLE_COUNT = {
  one: "{count} забележен узорак",
  few: "{count} забележена узорка",
  other: "{count} забележених узорака",
};
const ROOT_COUNT = {
  one: "{count} корен",
  few: "{count} корена",
  other: "{count} корена",
};
const SHARED_PATH_DESC = {
  one: "{count} место исте нити уређује ову путању. Ово је поклапање путање, а не откривени Git сукоб.",
  few: "{count} места исте нити уређују ову путању. Ово је поклапање путање, а не откривени Git сукоб.",
  other:
    "{count} места исте нити уређује ову путању. Ово је поклапање путање, а не откривени Git сукоб.",
};
const OMITTED_SEAT_COUNT = {
  one: "{count} место изостављено са мапе",
  few: "{count} места изостављена са мапе",
  other: "{count} места изостављено са мапе",
};
const DRAWN_SEAT_TOGGLE = {
  one: "Прикажи {count} место нацртано на мапи",
  few: "Прикажи {count} места нацртана на мапи",
  other: "Прикажи {count} места нацртаних на мапи",
};
const OMITTED_THREAD_COUNT = {
  one: "{count} нит изостављена са мапе",
  few: "{count} нити изостављене са мапе",
  other: "{count} нити изостављено са мапе",
};
const DRAWN_THREAD_TOGGLE = {
  one: "Прикажи {count} нит нацртану на мапи",
  few: "Прикажи {count} нити нацртане на мапи",
  other: "Прикажи {count} нити нацртаних на мапи",
};

export default {
  // Modes, scopes, toolbar, and wave review
  HOLO: "ХОЛО",
  CARDS: "КАРТИЦЕ",
  Live: "Уживо",
  "Constellation mission control": "Контрола мисија Сазвежђа",
  "Constellation filters": "Филтери Сазвежђа",
  "Constellation view": "Приказ Сазвежђа",
  "Thread scope": "Опсег нити",
  "Project filter": "Филтер пројеката",
  "More projects": "Још пројеката",
  "More projects ({count})": "Још пројеката ({count})",
  "Review wave": "Преглед таласа",
  "Review wave ×": "Преглед таласа ×",
  "Review wave, select to leave review": "Преглед таласа, изаберите да напустите преглед",
  "Wave {number}": "Талас {number}",
  "{wave} review": "Преглед: {wave}",
  "Orbital radar": "Орбитални радар",
  "Loading older threads…": "Учитавање старијих нити…",
  "Load older threads": "Учитај старије нити",
  "This wave is not loaded": "Овај талас није учитан",
  "Its seats are not in the current fleet data. Nothing is drawn in their place.":
    "Његова места нису у тренутним подацима Флоте. Ништа није нацртано уместо њих.",
  "Leave review": "Напусти преглед",
  "Wave not loaded": "Талас није учитан",
  "{wave} · {completed} of {total} done": "{wave} · {completed} од {total} завршено",
  "{count} still running": {
    one: "{count} још ради",
    few: "{count} још раде",
    other: "{count} још ради",
  },
  "{count} total in thread": "укупно {count} у нити",
  "Live totals are unchanged": "Укупни бројеви уживо нису измењени",

  // Empty states
  "No projects in orbit": "Нема пројеката у орбити",
  "No settled threads": "Нема завршених нити",
  "Nothing live in the constellation": "Ништа није активно у Сазвежђу",
  "Open a project to start a thread.": "Отворите пројекат да бисте започели нит.",
  "No thread in this view is running or waiting. Nothing is drawn that is not real.":
    "Ниједна нит у овом приказу не ради нити чека. Ништа се не црта што није стварно.",
  "Open a project": "Отвори пројекат",
  "Review completed wave": "Прегледај завршени талас",

  // Status labels (thread, seat, agent, PR, provider)
  Approval: "Одобрење",
  Input: "Унос",
  Preparing: "Припрема",
  Goal: "Циљ",
  Waiting: "Чека",
  Limited: "Ограничено",
  Thinking: "Размишља",
  Stopped: "Заустављено",
  draft: "нацрт",
  open: "отворен",
  closed: "затворен",
  merged: "спојен",
  ready: "спремно",
  warning: "упозорење",
  error: "грешка",
  disabled: "искључено",
  failure: "неуспех",
  "needs you": "чека на вас",
  live: "активно",
  quiet: "мирно",
  edit: "измена",
  write: "упис",
  read: "читање",
  exec: "извршавање",
  search: "претрага",

  // Cards view clusters and satellites
  "Inspect {label}": "Прегледај {label}",
  "Select {label}": "Изабери {label}",
  "Select {title}": "Изабери {title}",
  "{tokens} tok": "{tokens} ток.",
  "{title} mission cluster": "{title}: кластер мисија",
  "Open {title}": "Отвори {title}",
  "Live missions in this project": "Активне мисије у овом пројекту",
  "{count} mission": MISSION_COUNT,
  "{count} missions": MISSION_COUNT,
  "{count} needs you": {
    one: "{count} чека на вас",
    few: "{count} чекају на вас",
    other: "{count} чека на вас",
  },
  "{count} failed": {
    one: "{count} неуспешно",
    few: "{count} неуспешна",
    other: "{count} неуспешних",
  },
  "Active child agents": "Активни подређени агенти",
  "Show fewer seats": "Прикажи мање места",
  "+{count} more seats": {
    one: "+још {count} место",
    few: "+још {count} места",
    other: "+још {count} места",
  },
  "Show fewer threads": "Прикажи мање нити",
  "+{count} more threads": {
    one: "+још {count} нит",
    few: "+још {count} нити",
    other: "+још {count} нити",
  },
  "No active child agents": "Нема активних подређених агената",
  "{seats} edit {path} (path match, not a detected conflict)":
    "{seats} уређују {path} (поклапање путање, није откривен сукоб)",
  "SHARED EDIT PATH · {path}": "ЗАЈЕДНИЧКА ПУТАЊА ИЗМЕНЕ · {path}",
  "Show fewer shared edit paths": "Прикажи мање заједничких путања измене",
  "+{count} more shared edit paths": {
    one: "+још {count} заједничка путања измене",
    few: "+још {count} заједничке путање измене",
    other: "+још {count} заједничких путања измене",
  },
  "Ownership unresolved": "Власништво није разрешено",
  "Direct owner thread is not loaded. No route is drawn.":
    "Нит непосредног власника није учитана. Путања није нацртана.",
  "Seats without a known owner": "Места без познатог власника",
  "Owner unknown": "Непознат власник",

  // Fleet pulse HUD and provider quota dials
  "Selection, fleet pulse and provider pools": "Избор, пулс Флоте и скупови провајдера",
  "Fleet pulse": "Пулс Флоте",
  "Active seats": "Активна места",
  Missions: "Мисије",
  Worktrees: "Радна стабла",
  Tokens: "Токени",
  "{count} not loaded": {
    one: "{count} није учитано",
    few: "{count} нису учитана",
    other: "{count} није учитано",
  },
  "{count} without a known root": "{count} без познатог корена",
  "{count} paused": {
    one: "{count} паузирано",
    few: "{count} паузирана",
    other: "{count} паузираних",
  },
  "{count} outside enabled pools": "{count} ван укључених скупова",
  "All projects · Since your visit {minutes} min ago, {added} new · {settled} left live · {waiting} newly waiting":
    "Сви пројекти · Од ваше посете пре {minutes} мин: {added} нових · {settled} завршило рад · {waiting} ново чека",
  "partial baseline": "делимична основа",
  "Provider pools": "Скупови провајдера",
  "No providers enabled.": "Нема укључених провајдера.",
  "n/a": "н/п",
  "{percent}% left": "преостало {percent}%",
  "{label} quota unreported · {status}": "{label}: квота није пријављена · {status}",
  "{label} quota {percent}% remaining · {status}": "{label}: квота преостало {percent}% · {status}",
  Quota: "Квота",
  "{label} left": "{label} преостало",
  "{label} quota dial": "{label}: индикатор квоте",
  "{count} live": {
    one: "{count} активно",
    few: "{count} активна",
    other: "{count} активних",
  },
  "{count} root": ROOT_COUNT,
  "{count} roots": ROOT_COUNT,
  "{count} inferred": {
    one: "{count} претпостављено",
    few: "{count} претпостављена",
    other: "{count} претпостављених",
  },
  "reset {resets}": "ресет {resets}",

  // Orbital instrument
  project: "пројекат",
  thread: "нит",
  seat: "место",
  projects: { one: "пројекат", few: "пројекта", other: "пројеката" },
  threads: { one: "нит", few: "нити", other: "нити" },
  seats: { one: "место", few: "места", other: "места" },
  "Orbital map. Arrow keys move along a ring, Up and Down move between rings.":
    "Орбитална мапа. Стрелице померају дуж прстена, а стрелице нагоре и надоле прелазе између прстенова.",
  "{count} project": PROJECT_COUNT,
  "{count} projects": PROJECT_COUNT,
  "{count} thread": THREAD_COUNT,
  "{count} threads": THREAD_COUNT,
  "{count} seat": SEAT_COUNT,
  "{count} seats": SEAT_COUNT,
  "{count} more seat in {title}": MORE_SEAT_IN_THREAD,
  "{count} more seats in {title}": MORE_SEAT_IN_THREAD,
  "{count} more thread": MORE_THREAD_COUNT,
  "{count} more threads": MORE_THREAD_COUNT,
  "{threads} with {seats}": "{threads} са {seats}",
  "{seat}, {state}, in {thread}": "{seat}, {state}, у нити {thread}",
  "{count} editor": EDITOR_COUNT,
  "{count} editors": EDITOR_COUNT,
  "Shared edit path {path}, {editors}": "Заједничка путања измене {path}, {editors}",
  "Shared edit path · {path}": "Заједничка путања измене · {path}",
  "Fleet overview": "Преглед Флоте",
  Seat: "Место",
  Seats: "Места",
  "Shared edit path": "Заједничка путања измене",
  "{visible} of {total} seats drawn · {count} counted in +N marks": {
    one: "Приказано {visible} од {total} места · {count} убројано у +N ознаке",
    few: "Приказано {visible} од {total} места · {count} убројана у +N ознаке",
    other: "Приказано {visible} од {total} места · {count} убројано у +N ознаке",
  },

  // Orbit inspector panels
  "Selection details": "Детаљи избора",
  "Nothing waiting on you": "Ништа не чека на вас",
  "Trace a project, or select a thread or seat to inspect it here.":
    "Пратите пројекат или изаберите нит или место да бисте их овде прегледали.",
  "Show first {count}": "Прикажи првих {count}",
  "Show all {count} seats": {
    one: "Прикажи {count} место",
    few: "Прикажи сва {count} места",
    other: "Прикажи свих {count} места",
  },
  "Show all {count} threads": {
    one: "Прикажи {count} нит",
    few: "Прикажи све {count} нити",
    other: "Прикажи свих {count} нити",
  },
  "{label} · instance unknown": "{label} · непозната инстанца",
  "Open {label} in Neural Grid": "Отвори {label} у Неуронској мрежи",
  "Same working directory": "Исти радни директоријум",
  "Different working directories": "Различити радни директоријуми",
  "Working directory unknown for at least one editor":
    "Радни директоријум је непознат за бар једног агента",
  "Review request": "Прегледај захтев",
  "Thread actions": "Радње нити",
  "No wave is loaded for this thread": "Ниједан талас није учитан за ову нит",
  "Locate wave": "Пронађи талас",
  "No child seats in this view.": "Нема подређених места у овом приказу.",
  Owner: "Власник",
  "Delegate thread": "Делегирана нит",
  "nested delegate": "угнежђени делегат",
  "nested delegate, {count} levels deep": {
    one: "угнежђени делегат, {count} ниво дубоко",
    few: "угнежђени делегат, {count} нивоа дубоко",
    other: "угнежђени делегат, {count} нивоа дубоко",
  },
  inferred: "претпостављено",
  Activity: "Активност",
  "No activity reported": "Нема пријављене активности",
  "Not running": "Није покренуто",
  Elapsed: "Протекло",
  Path: "Путања",
  "Working directory not reported": "Радни директоријум није пријављен",
  "Working set": "Радни скуп",
  "{title} recorded activity": "{title}: забележена активност",
  "{count} recorded sample": RECORDED_SAMPLE_COUNT,
  "{count} recorded samples": RECORDED_SAMPLE_COUNT,
  "No recorded activity samples.": "Нема забележених узорака активности.",
  "Seat actions": "Радње места",
  Inspect: "Прегледај",
  "Pinned for Compare": "Закачено за Упореди",
  "Pin for Compare": "Закачи за Упореди",
  "Open owner": "Отвори власника",
  "Open owner beside": "Отвори власника поред",
  "{count} seat of one thread edit this path. This is a path match, not a detected Git conflict.":
    SHARED_PATH_DESC,
  "{count} seats of one thread edit this path. This is a path match, not a detected Git conflict.":
    SHARED_PATH_DESC,
  "op unknown": "непозната радња",
  "directory unknown": "непознат директоријум",
  "Threads not drawn": "Нити које нису нацртане",
  "Project actions": "Радње пројекта",
  "Project root": "Корен пројекта",
  "Filter to project": "Филтрирај на пројекат",
  "New thread here": "Нова нит овде",
  "The map counts some threads in a +N mark. Select one to place it on the map.":
    "Мапа сабира поједине нити у +N ознаку. Изаберите једну да је поставите на мапу.",
  "Seats not drawn": "Места која нису нацртана",
  "No branch": "Без гране",
  "The map counts some seats in a +N mark. Select one to place it on the map.":
    "Мапа сабира поједина места у +N ознаку. Изаберите једно да га поставите на мапу.",
  Selection: "Избор",
  "No longer in this view": "Више није у овом приказу",
  "The selected item left the current filter or finished updating. Nothing was opened or changed.":
    "Изабрана ставка више не припада тренутном филтеру или је завршила ажурирање. Ништа није отворено нити измењено.",
  "Clear selection": "Очисти избор",
  "Direct owner": "Непосредни власник",
  "Direct owner not loaded": "Непосредни власник није учитан",
  "Draft preserved": "Нацрт је сачуван",
  "Not open in workspace": "Није отворено у радном простору",
  "Return to pane {pane}": "Повратак на окно {pane}",
  "Choose pane to replace": "Изабери окно за замену",
  "Owner thread unknown": "Нит власника је непозната",
  "Back to overview": "Назад на преглед",
  "Projects in view": "Пројекти у приказу",
  "{count} seat omitted from map": OMITTED_SEAT_COUNT,
  "{count} seats omitted from map": OMITTED_SEAT_COUNT,
  "Hide seats drawn on map": "Сакриј места нацртана на мапи",
  "Show {count} seat drawn on map": DRAWN_SEAT_TOGGLE,
  "Show {count} seats drawn on map": DRAWN_SEAT_TOGGLE,
  "Seats drawn on map": "Места нацртана на мапи",
  "{count} thread omitted from map": OMITTED_THREAD_COUNT,
  "{count} threads omitted from map": OMITTED_THREAD_COUNT,
  "Hide threads drawn on map": "Сакриј нити нацртане на мапи",
  "Show {count} thread drawn on map": DRAWN_THREAD_TOGGLE,
  "Show {count} threads drawn on map": DRAWN_THREAD_TOGGLE,
  "Threads drawn on map": "Нити нацртане на мапи",
  "Selection updated": "Избор је ажуриран",
  "Seat completed": "Место је завршено",
  "Seat failed": "Место је неуспешно",
  "Seat stopped": "Место је заустављено",
  "This seat left live totals during your detour. Completed evidence stays separate from current live totals.":
    "Ово место је напустило активне бројеве током вашег обиласка. Завршени докази остају одвојени од тренутних активних бројева.",
  "Reveal owner": "Прикажи власника",
  "Outside project filter": "Ван филтера пројекта",
  "Belongs to {project}, which is hidden by the active project filter.":
    "Припада пројекту {project}, који је сакривен активним филтером пројекта.",
  "Show all projects": "Прикажи све пројекте",
  "Thread settled": "Нит је завршена",
  "Thread returned to live": "Нит је поново активна",
  "This thread left the Live filter during your detour. Completed evidence stays separate from current live totals.":
    "Ова нит је напустила филтер Уживо током вашег обиласка. Завршени докази остају одвојени од тренутних активних бројева.",
  "This thread became active again and left the Settled filter.":
    "Ова нит је поново постала активна и напустила филтер Завршено.",
  "Show all threads": "Прикажи све нити",
} satisfies Messages;
