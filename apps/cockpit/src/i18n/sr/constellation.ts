import type { Messages } from "../index.ts";

const SEAT_COUNT = {
  one: "{count} место",
  few: "{count} места",
  other: "{count} места",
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
const OVERFLOW_COLLISION_COUNT = {
  one: "{count} заједничка путања измене у прекорачењу",
  few: "{count} заједничке путање измене у прекорачењу",
  other: "{count} заједничких путања измене у прекорачењу",
};

export default {
  // Modes, scopes, toolbar, and wave review
  "Star map": "Звездана мапа",
  Cards: "Картице",
  Live: "Уживо",
  "Constellation mission control": "Контрола мисија Сазвежђа",
  "Constellation controls": "Контроле Сазвежђа",
  "Constellation view": "Приказ Сазвежђа",
  "Thread scope": "Опсег нити",
  "Review wave": "Преглед таласа",
  "Review wave ×": "Преглед таласа ×",
  "Review wave, select to leave review": "Преглед таласа, изаберите да напустите преглед",
  "Wave {number}": "Талас {number}",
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

  // Star-chart field, legend, and floating inspector
  "shared edit": "заједничка измена",
  "NEEDS YOU": "ЧЕКА НА ВАС",
  PAUSED: "ПАУЗИРАНО",
  FAILED: "НЕУСПЕХ",
  Orchestrator: "Оркестратор",
  "Active (orbiting)": "Активан (у орбити)",
  "Needs you": "Чека на вас",
  "Same repo": "Исти репо",
  "Ownership unresolved · {count}": "Неразрешено власништво · {count}",
  "Reset view": "Ресетуј приказ",
  "Close inspector": "Затвори инспектор",
  "Additional subagents": "Додатни подагенти",
  "+{count} more subagents": {
    one: "+још {count} подагент",
    few: "+још {count} подагента",
    other: "+још {count} подагената",
  },
  "Click to inspect all seats": "Кликните за преглед свих места",
  "{count} subagent": {
    one: "{count} подагент",
    few: "{count} подагента",
    other: "{count} подагената",
  },
  "{count} subagents": {
    one: "{count} подагент",
    few: "{count} подагента",
    other: "{count} подагената",
  },
  "Constellation star map. Arrow keys move between orchestrators and orbiting subagents.":
    "Звездана мапа Сазвежђа. Стрелице се крећу између оркестратора и подагената у орбити.",

  // Empty states
  "No projects in orbit": "Нема пројеката у орбити",
  "No settled threads": "Нема завршених нити",
  "Nothing live in the constellation": "Ништа није активно у Сазвежђу",
  "No orchestrators in this view": "Нема оркестратора у овом приказу",
  "Open a project to start a thread.": "Отворите пројекат да бисте започели нит.",
  "No thread in this view is running or waiting. Nothing is drawn that is not real.":
    "Ниједна нит у овом приказу не ради нити чека. Ништа се не црта што није стварно.",
  "Seats without a loaded owner are still tracked. Open the unresolved ownership notice below to inspect them.":
    "Места без учитаног власника се и даље прате. Отворите обавештење о неразрешеном власништву испод да бисте их прегледали.",
  "Open a project": "Отвори пројекат",
  "Review completed wave": "Прегледај завршени талас",

  // Status labels (thread, seat, PR, working-set ops)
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
  edit: "измена",
  write: "упис",
  read: "читање",
  exec: "извршавање",
  search: "претрага",

  // Cards view and satellites
  "Select {label}": "Изабери {label}",
  "Select {title}": "Изабери {title}",
  "{tokens} tok": "{tokens} ток.",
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
  "{count} not loaded": {
    one: "{count} није учитано",
    few: "{count} нису учитана",
    other: "{count} није учитано",
  },

  // Star-map screen-reader labels
  "{count} seat": SEAT_COUNT,
  "{count} seats": SEAT_COUNT,
  "{seat}, {state}, in {thread}": "{seat}, {state}, у нити {thread}",
  "{count} editor": EDITOR_COUNT,
  "{count} editors": EDITOR_COUNT,
  "Shared edit path {path}, {editors}": "Заједничка путања измене {path}, {editors}",
  "Shared edit in overflow": "Заједничка измена у прекорачењу",
  "{count} shared edit path in overflow": OVERFLOW_COLLISION_COUNT,
  "{count} shared edit paths in overflow": OVERFLOW_COLLISION_COUNT,
  "Shared edit paths in overflow": "Заједничке путање измене у прекорачењу",
  "These paths involve subagents omitted from the map. Select a path to inspect every editor.":
    "Ове путање укључују подагенте изостављене са мапе. Изаберите путању да прегледате све агенте.",
  "Tokens not reported": "Токени нису пријављени",
  Seats: "Места",
  "Shared edit path": "Заједничка путања измене",

  // Floating inspector panels
  "Selection details": "Детаљи избора",
  "Show first {count}": "Прикажи првих {count}",
  "Show all {count} seats": {
    one: "Прикажи {count} место",
    few: "Прикажи сва {count} места",
    other: "Прикажи свих {count} места",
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
  "Project root": "Корен пројекта",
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
  "{count} seat omitted from map": OMITTED_SEAT_COUNT,
  "{count} seats omitted from map": OMITTED_SEAT_COUNT,
  "Hide seats drawn on map": "Сакриј места нацртана на мапи",
  "Show {count} seat drawn on map": DRAWN_SEAT_TOGGLE,
  "Show {count} seats drawn on map": DRAWN_SEAT_TOGGLE,
  "Seats drawn on map": "Места нацртана на мапи",
  "Selection updated": "Избор је ажуриран",
  "Seat completed": "Место је завршено",
  "Seat failed": "Место је неуспешно",
  "Seat stopped": "Место је заустављено",
  "This seat left live totals during your detour. Completed evidence stays separate from current live totals.":
    "Ово место је напустило активне бројеве током вашег обиласка. Завршени докази остају одвојени од тренутних активних бројева.",
  "Reveal owner": "Прикажи власника",
  "Thread settled": "Нит је завршена",
  "Thread returned to live": "Нит је поново активна",
  "This thread left the Live filter during your detour. Completed evidence stays separate from current live totals.":
    "Ова нит је напустила филтер Уживо током вашег обиласка. Завршени докази остају одвојени од тренутних активних бројева.",
  "This thread became active again and left the Settled filter.":
    "Ова нит је поново постала активна и напустила филтер Завршено.",
  "Show all threads": "Прикажи све нити",
} satisfies Messages;
