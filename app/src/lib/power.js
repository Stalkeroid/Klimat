// Світло (електрика) — за датчиком батареї (role: 'heater'): опалення працює лише тоді, коли є світло.
//
// Правило (затверджене) — лише відносні зміни, без конкретних температур:
//  • світло з'явилось: за 3 заміри (3 проміжки між 4 точками, ≈15 хв) батарея виросла на ≥ POWER_STEP°,
//    або (після засіченого вимкнення) відіграла ≥ RISE_SHARE того, що втратила за це вимкнення, але не менше MIN_DROP° —
//    після короткого вимкнення батарея не встигає охолонути на 5°, тож і вирости на 5° не може;
//  • світло зникло: за 3 заміри батарея втратила ≥ DROP_SHARE своєї різниці з кімнатою (батарея − кімната),
//    але не менше MIN_DROP° (щоб шум холодної батареї не перемикав стан); без даних кімнати — ≥ POWER_STEP°.
//    вимкнення підтверджується, лише якщо ще 2 заміри після нього батарея не росте (провітрювання дає провал,
//    після якого вона одразу відновлюється); наживо через це вимкнення з'являється на ~10 хв пізніше.
//    Остигання сповільнюється, коли різниця менша, тому поріг у частках різниці, а не в градусах;
//  • час події — точка зламу: останній замір «плато» перед різкою зміною;
//  • повільний дрейф (остигання, проблеми на ТЕЦ тощо) стан не перемикає;
//  • стан переходить з попереднього дня: якщо вчора закінчилось світлом і сьогодні різких стрибків не було — світло є
//    (стан на початок доби — priorState у store.svelte.js); вимкнення, що почалось учора, переходить разом
//    з температурою на його початку, тож і сьогодні його завершує відносне правило, а не лише +5°;
//  • наживо: якщо від шлюзу немає даних понад SILENCE, вважаємо, що світла немає (з останнього заміру до «зараз»);
//    коли буфер шлюзу довантажиться, вирішує батарея;
//  • в історії прогалина без даних понад SILENCE — «невідомо»; стан після неї — за зміною температури через прогалину,
//    а якщо різкої зміни не було — той самий, що й до прогалини.
//
// Повертає відрізки доби { a, b, s }, де s: 'on' — є світло, 'off' — немає, 'unk' — невідомо.

export const POWER_STEP = 5;        // °C за 3 заміри
export const SILENCE = 30 * 60000;  // тиша шлюзу / прогалина в даних
export const DROP_SHARE = 0.10;     // частка різниці «батарея − кімната» за 3 заміри
export const MIN_DROP = 2;
const NOISE = 0.05;               // °C — коливання датчика, що не вважається підйомом
export const RISE_SHARE = 0.4;     // частка втраченого за вимкнення, яку батарея відіграла за 3 заміри          // °C за 3 заміри — найменший спад, що вважається вимкненням
const MAX_SPAN = 25 * 60000;        // 3 проміжки мають вкладатися в 25 хв (без пропусків)

// Ряд батареї для визначення світла: { ts, t, r }, де r — температура кімнати в тому самому записі
// (медіана решти датчиків: холодний датчик біля вікна чи гарячий біля батареї її не зсувають).
export function heaterSeries(raw, heater) {
  if (heater < 0 || !raw[heater]) return [];
  const rows = new Map();
  raw.forEach((arr, k) => { if (k !== heater) for (const p of arr) (rows.get(p.ts) || rows.set(p.ts, []).get(p.ts)).push(p.t); });
  return raw[heater].map((p) => {
    const v = rows.get(p.ts);
    if (!v || !v.length) return p;
    v.sort((a, b) => a - b);
    const m = v.length >> 1;
    return { ts: p.ts, t: p.t, r: v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2 };
  });
}

// Чи це вимкнення: спад d (від'ємний) від точки p (початок відрізка)
function isDrop(d, p) {
  if (p.r == null) return d <= -POWER_STEP;
  return d <= -Math.max(MIN_DROP, DROP_SHARE * (p.t - p.r));
}

// Події з ряду замірів { ts, t } (відсортованих). Повертає [{ ts, s, gap? }]: s — стан, що почався в момент ts.
// prior — стан на початок ряду: 'on' | 'off' | 'unk' | null або { s, offT, low } (з endState попереднього ряду,
// щоб вимкнення, яке почалось учора, можна було завершити за відносним правилом і сьогодні).
export function powerEvents(arr, prior = null) {
  const ev = [];
  const p = prior && typeof prior === 'object' ? prior : { s: prior };
  let state = p.s === 'unk' ? null : p.s ?? null, known = state;   // known — останній відомий стан (для прогалин)
  let offT = state === 'off' && p.offT != null ? p.offT : null;   // температура на початку вимкнення
  let low = offT != null ? (p.low ?? offT) : Infinity;             // найнижча відтоді
  const isRise = (d) => d >= POWER_STEP || (state === 'off' && offT != null && d >= Math.max(MIN_DROP, RISE_SHARE * (offT - low)));
  const set = (ts, s, extra) => { if (s !== state) { ev.push(Object.assign({ ts, s }, extra)); state = s; } if (s !== 'unk') known = s; };
  for (let i = 1; i < arr.length; i++) {
    if (state === 'off') low = Math.min(low, arr[i - 1].t);
    // прогалина: невідомо до наступного заміру; після неї — за різкою зміною через прогалину, інакше як було
    if (arr[i].ts - arr[i - 1].ts > SILENCE) {
      ev.push({ ts: arr[i - 1].ts, s: 'unk', gap: true }); state = 'unk';
      const d = arr[i].t - arr[i - 1].t;
      const after = isDrop(d, arr[i - 1]) ? 'off' : isRise(d) ? 'on' : known;
      if (after) set(arr[i].ts, after);
      continue;
    }
    if (i < 3 || arr[i].ts - arr[i - 3].ts > MAX_SPAN) continue;
    const d = arr[i].t - arr[i - 3].t;
    // вимкнення підтверджуємо лише якщо батарея й далі холоне: ще 2 заміри без підйому
    // (провітрювання дає короткий провал, після якого батарея одразу відновлюється)
    const holds = () => i + 2 < arr.length && arr[i + 2].ts - arr[i].ts <= MAX_SPAN &&
      arr[i + 1].t <= arr[i].t + NOISE && arr[i + 2].t <= arr[i + 1].t + NOISE;
    if (d < 0 ? isDrop(d, arr[i - 3]) && holds() : isRise(d)) {
      const s = d < 0 ? 'off' : 'on', sign = Math.sign(d);
      if (s === state) continue;
      // точка зламу: від останнього заміру йдемо назад, поки температура помітно змінювалась у той самий бік
      const floor = ev.length ? ev[ev.length - 1].ts : -Infinity;
      let j = i;
      while (j > 0 && arr[j - 1].ts > floor && arr[j].ts - arr[j - 1].ts <= SILENCE && (arr[j].t - arr[j - 1].t) * sign >= 0.3) j--;
      if (s === 'off') { offT = arr[j].t; low = arr[j].t; }
      set(arr[j].ts, s);
    }
  }
  if (state === 'off' && arr.length) low = Math.min(low, arr[arr.length - 1].t);
  ev.end = { s: state, offT, low };
  return ev;
}

// Стан наприкінці ряду (останній відомий) для переходу на наступну добу: { s, offT, low }.
// Без prior: null, якщо подій не було. З prior (стан на початок ряду): стан наприкінці з урахуванням prior —
// так доба, де подія залежить від учорашнього стану (вимкнення, що закінчилось після півночі), теж передає свій стан далі.
export function endState(arr, prior = null) {
  const ev = powerEvents(arr, prior);
  if (prior != null) {
    const e = ev.end;
    return e.s === 'off' ? e : e.s ? { s: e.s } : prior;
  }
  const known = ev.filter((e) => e.s !== 'unk');
  if (!known.length) return null;
  const s = known[known.length - 1].s;
  return s === 'off' && ev.end.s === 'off' ? ev.end : { s };
}

// Відрізки за проміжок [from, to). now — «зараз» для живого режиму (null в архіві).
export function powerTimeline(arr, from, to, now, prior = 'unk') {
  const ev = powerEvents(arr, prior);
  prior = prior && typeof prior === 'object' ? prior.s : prior;
  const end = now != null ? Math.min(to, now) : to;
  const last = arr.length ? arr[arr.length - 1].ts : null;
  // наживо: шлюз мовчить понад SILENCE — світла немає (попередньо)
  if (now != null && last != null && now - last > SILENCE) ev.push({ ts: last, s: 'off', silent: true });
  // після останнього заміру в архіві — невідомо
  if (now == null && last != null && last < end - SILENCE) ev.push({ ts: last, s: 'unk', gap: true });
  // на початку доби довго немає даних (прогалина через північ) — невідомо до першого заміру, далі стан як був
  const head = arr.length ? arr[0].ts : end, headGap = head - from > SILENCE;
  if (headGap && arr.length) ev.unshift({ ts: head, s: prior || 'unk' });
  const segs = [];
  let s = headGap ? 'unk' : prior || 'unk', a = from;
  const push = (b) => { if (b > a) { const p = segs[segs.length - 1]; if (p && p.s === s && p.b === a) p.b = b; else segs.push({ a, b, s }); } };
  for (const e of ev) {
    if (e.ts <= from) { s = e.s; continue; }
    if (e.ts >= end) break;
    push(e.ts); a = e.ts; s = e.s;
  }
  push(end);
  // поточний стан і з якого часу
  const cur = ev.length ? ev[ev.length - 1] : null;
  return { segs, state: cur ? cur.s : headGap ? 'unk' : (prior || 'unk'), since: cur ? cur.ts : null, silent: !!(cur && cur.silent) };
}
