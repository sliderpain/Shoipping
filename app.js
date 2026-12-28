/* =========================================================
   רשימת קניות משותפת
   ---------------------------------------------------------
   הדביקו כאן את כתובת ה-Web App של Apps Script
   (מסתיימת ב-/exec), בין הגרשיים:
   ========================================================= */
const API_URL = 'https://script.google.com/macros/s/AKfycbwZ3FeeOGlYx81rNZierVcIlYNANUsqtUYWZvm_i9frQpEVUl41PQH6dDy6jisDAa8J/exec';

const DEFAULT_CATEGORY = 'כללי';
const POLL_MS = 5000;
const KEY_STORAGE = 'shopping-key';
const LAST_CAT_STORAGE = 'shopping-last-cat';
const LIST_STORAGE = 'shopping-list';      // הרשימה שפתוחה בטלפון הזה
const DATA_STORAGE = 'shopping-data';      // העותק האחרון שהגיע מהשרת, כדי שהרשימה תיפתח גם בלי קליטה
const OP_STORAGE = 'shopping-op:';         // שינויים שעוד לא הגיעו לשרת, כל אחד בנפרד
const SAVE_TIMEOUT_MS = 15000;
const BATCH_TIMEOUT_MS = 30000;
const BATCH_SIZE = 20;                     // כמה שינויים שולחים יחד
const SLOW_MS = 4000;                      // שינוי שמחכה יותר מזה: אומרים על המסך, וממשיכים לקבל עדכונים בלי לחכות לו
const READ_TIMEOUT_MS = 15000;

const $ = (id) => document.getElementById(id);
const norm = (s) => String(s).trim().replace(/\s+/g, ' ').toLowerCase();

/* ---------- אחסון מקומי (עם הגנה במקרה שהדפדפן חוסם) ---------- */
const store = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
  del(k) { try { localStorage.removeItem(k); } catch (e) {} },
  keys(prefix) { try { return Object.keys(localStorage).filter((k) => k.startsWith(prefix)).sort(); } catch (e) { return []; } },
};

/* מה שרואים על המסך = מה שהשרת שלח לאחרונה (base) + השינויים שעוד לא הגיעו אליו (queue).
   שינוי נשאר בתור, גם אם סוגרים את האפליקציה, עד שהשרת מאשר אותו. */
const EMPTY = { items: [], categories: [DEFAULT_CATEGORY], memory: {}, lists: [] };
const parse = (text) => { try { return JSON.parse(text); } catch (e) { return null; } };
let base = parse(store.get(DATA_STORAGE));
let queue = store.keys(OP_STORAGE).map((k) => ({ k, payload: parse(store.get(k)), saved: true })).filter((op) => op.payload);
let state = EMPTY;
let key = store.get(KEY_STORAGE);
let offline = false;
let sending = null;      // השליחה שבדרך עכשיו: { stop, since }
let refreshing = null;   // הבדיקה שבדרך עכשיו, אותו דבר
let lastRead = 0;        // מתי הגיע עדכון בפעם האחרונה
let epoch = 0;           // עולה בכל שמירה שהגיעה, כדי לזהות רענון שהתיישן

/* ---------- תקשורת עם השרת ---------- */
async function call(payload, stop = new AbortController()) {
  // בקשה שנתקעה בקליטה חלשה לא תעצור את כל השאר
  const timer = setTimeout(() => stop.abort(), payload.action.startsWith('get') ? READ_TIMEOUT_MS
    : payload.action === 'batch' ? BATCH_TIMEOUT_MS : SAVE_TIMEOUT_MS);
  let json;
  try {
    const res = await fetch(API_URL, {
      signal: stop.signal,
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // בלי בקשת preflight
      body: JSON.stringify({ key, ...payload }),
    });
    json = await res.json();
  } finally {
    clearTimeout(timer);
  }
  if (!json.ok) {
    const err = new Error(json.error || 'error');
    err.code = json.error;
    throw err;
  }
  return payload.action === 'getImage' ? json.image : json;
}

async function refresh() {
  if (!key || refreshing || document.hidden) return;
  const me = refreshing = { stop: new AbortController(), since: Date.now() };
  const startedAt = epoch;
  try {
    const { data } = await call({ action: 'get' }, me.stop);
    lastRead = Date.now();
    setOffline(false);
    if (startedAt === epoch) setBase(data);
  } catch (e) {
    if (refreshing === me) handleError(e);
  } finally {
    if (refreshing === me) refreshing = null;
  }
}

/** האם יש שינוי שמחכה כבר זמן מה? */
const waiting = () => queue.length > 0 && Date.now() - queue[0].payload.at > SLOW_MS;

/** שולח את מה שמחכה ובודק מה חדש. שליחה שנתקעה לא עוצרת את קבלת העדכונים. */
function sync() {
  if (queue.length) flush();
  if (!queue.length || waiting()) refresh();
  paintNet();
}

/** האפליקציה חזרה למסך או שהקליטה חזרה: בקשה שנשארה תקועה מקודם מוחלפת מיד בחדשה */
function wake() {
  if (document.hidden) return;
  const old = Date.now() - SLOW_MS;
  if (sending && sending.since < old) { sending.stop.abort(); sending = null; }
  if (refreshing && refreshing.since < old) { refreshing.stop.abort(); refreshing = null; }
  sync();
}

/** זמן השינוי האחרון של הפריט כפי שהגיע מהשרת (0 = השרת עוד לא מכיר אותו) */
const seenOf = (id) => ((base && base.items.find((i) => i.id === id)) || {}).updated || 0;

/** מוסיף לשינוי מזהה משלו, ולמחיקה או "נקנה" גם מה ראינו: כך השרת לא יעלים פריט שהשתנה בינתיים */
function stamp(payload) {
  if (!payload.op) payload.op = newId();
  if (payload.seen === undefined && (payload.action === 'delete' || payload.action === 'setBought')) payload.seen = seenOf(payload.id);
  return payload;
}

function keep(op) {
  store.set(op.k, JSON.stringify(op.payload));
  op.saved = store.get(op.k) !== null;
}

let opCounter = 0;
/** משנה מיד על המסך, שומר בטלפון, ושולח לשרת ברקע (לפי הסדר) */
function write(payload) {
  const op = { k: OP_STORAGE + Date.now() + '-' + String(opCounter++).padStart(6, '0'), payload: stamp({ ...payload, at: Date.now() }) };
  queue.push(op);
  keep(op);
  rebuild();
  render();
  flush();
  setTimeout(paintNet, SLOW_MS + 100);
}

async function flush() {
  if (sending || !key) return;
  const me = sending = { stop: null, since: 0 };
  try {
    while (queue.length && key && sending === me) {
      // מה שחלון אחר של האפליקציה כבר שלח, לא שולחים שוב
      const left = queue.filter((op) => !op.saved || store.get(op.k) !== null);
      if (left.length !== queue.length) {
        queue = left;
        rebuild();
        render();
        refresh();
        continue;
      }
      const together = !!base && base.api >= 2;   // שרת ישן מקבל שינוי אחד בכל פעם
      const ops = queue.slice(0, together ? BATCH_SIZE : 1);
      me.stop = new AbortController();
      me.since = Date.now();
      let json;
      try {
        json = await call(together ? { action: 'batch', ops: ops.map((op) => op.payload) } : ops[0].payload, me.stop);
      } catch (e) {
        if (sending !== me) return;               // הוחלפה בשליחה חדשה
        if (!together && e.code && e.code !== 'unauthorized' && failed(ops[0])) continue;
        // אם עדכונים מגיעים, יש חיבור, ורק השליחה מתעכבת
        if (e.code === 'unauthorized' || Date.now() - lastRead > 2 * POLL_MS) handleError(e);
        return;
      }
      if (sending !== me) return;
      epoch++;
      setOffline(false);
      if (together && !json.results) {            // השרת הוחזר לגרסה ישנה: לא בוצע כלום, שולחים אחד-אחד
        base.api = 1;
        continue;
      }
      const results = json.results || [];
      let retry = false;
      ops.forEach((op, i) => {
        const result = results[i] || {};
        if (result.error) { if (!failed(op)) retry = true; return; }
        forget(op);
        settle(op.payload, result, json.data);
      });
      setBase(json.data);
      if (retry) return;                          // מנסים שוב בבדיקה הבאה
    }
  } finally {
    if (sending === me) sending = null;
    paintNet();
  }
}

/** השרת ענה שהוא לא מצליח: מנסים שוב, ואחרי 5 פעמים מוותרים כדי לא לתקוע את השאר */
function failed(op) {
  op.tries = (op.tries || 0) + 1;
  if (op.tries < 5) return false;
  forget(op);
  rebuild();
  render();
  toast('שינוי אחד לא נשמר. בדקו את הרשימה');
  return true;
}

function forget(op) {
  queue = queue.filter((o) => o !== op);
  store.del(op.k);
}

/** אחרי שמירה שהצליחה: מתאים את מה שנשאר בתור למה שהשרת קבע */
function settle(done, result, data) {
  if (result.skipped) {
    const it = data.items.find((i) => i.id === done.id);
    if (it && it.status !== 'bought') toast(`${it.name}: נוסף שוב בינתיים, ונשאר ברשימה`);
    return;
  }
  if (done.action === 'add' || done.action === 'setBought' || done.action === 'setActive') {
    // אם הפריט כבר היה שם (נוסף מהטלפון השני), השינויים הבאים שייכים למזהה שלו
    const it = data.items.find((i) => i.id === (result.id || done.id))
      || (done.action === 'add' && data.items.find((i) => i.list === done.list && norm(i.name) === norm(done.name)));
    if (it) queue.forEach((op) => {
      if (op.payload.id !== done.id && op.payload.id !== it.id) return;
      op.payload.id = it.id;
      if (op.payload.seen !== undefined) op.payload.seen = Math.max(op.payload.seen, result.v || (result.id ? 0 : it.updated));
      keep(op);
    });
  }
  if (done.action === 'setImage' && done.data) {
    // התמונה כבר אצלנו, אין צורך להוריד אותה שוב
    const it = data.items.find((i) => i.id === done.id);
    if (it && it.image) imgCache.set(it.id, { v: it.image, data: done.data });
  }
}

let shown = '';
function setBase(data) {
  if (!data.lists) data.lists = [];
  base = data;
  store.set(DATA_STORAGE, JSON.stringify(data));
  rebuild();
  // בונים את המסך מחדש רק אם משהו באמת השתנה
  if (imgRetry || shown !== JSON.stringify(state)) { imgRetry = false; render(); }
}

function rebuild() {
  state = JSON.parse(JSON.stringify(base || EMPTY));
  if (!state.categories.includes(DEFAULT_CATEGORY)) state.categories.push(DEFAULT_CATEGORY);
  const mine = new Set();   // פריטים שיש להם שינוי קודם בתור הזה
  queue.forEach((op) => applyOp(op.payload, mine));
}

/** אותו שינוי שהשרת יעשה (act_ בקובץ Code.gs), על העותק שבטלפון */
function applyOp(p, mine) {
  const it = state.items.find((i) => i.id === p.id);
  // הפריט השתנה בטלפון השני אחרי שלחצו כאן: השרת לא יבצע, אז גם לא מסתירים אותו
  if (it && p.seen !== undefined && !mine.has(p.id) && it.updated !== p.seen) return;
  switch (p.action) {
    case 'add': {
      const same = state.items.find((i) => i.list === p.list && norm(i.name) === norm(p.name));
      const now = { category: p.category, qty: p.qty, unit: p.unit, status: 'active', updated: p.at };
      mine.add(same ? same.id : p.id);
      if (same) Object.assign(same, now);
      else state.items.push({ id: p.id, name: p.name, list: p.list, image: '', ...now });
      state.memory[norm(p.name)] = p.category;
      break;
    }
    case 'setBought':
    case 'setActive':
      mine.add(p.id);
      if (it) Object.assign(it, { status: p.action === 'setBought' ? 'bought' : 'active', updated: p.at });
      break;
    case 'changeCategory':
      if (it) { it.category = p.category; state.memory[norm(it.name)] = p.category; }
      break;
    case 'setQty':
      if (it) Object.assign(it, { qty: p.qty, unit: p.unit });
      break;
    case 'setImage':
      if (!it) break;
      it.image = p.data ? 'local' + p.at : '';
      if (p.data) imgCache.set(it.id, { v: it.image, data: p.data });
      break;
    case 'delete':
      state.items = state.items.filter((i) => i.id !== p.id);
      break;
    case 'addCategory':
      if (!state.categories.includes(p.name)) state.categories.push(p.name);
      break;
    case 'deleteCategory':
      state.categories = state.categories.filter((c) => c !== p.name);
      state.items.forEach((i) => { if (i.category === p.name) i.category = DEFAULT_CATEGORY; });
      break;
    case 'reorderCategories':
      state.categories = p.names.filter((c) => state.categories.includes(c))
        .concat(state.categories.filter((c) => !p.names.includes(c)));
      break;
    case 'addList':
      if (!state.lists.some((l) => l.id === p.id)) state.lists.push({ id: p.id, name: p.name });
      break;
    case 'renameList':
      state.lists.forEach((l) => { if (l.id === p.id) l.name = p.name; });
      break;
    case 'deleteList':
      if (state.lists.length <= 1) break;
      state.lists = state.lists.filter((l) => l.id !== p.id);
      state.items = state.items.filter((i) => i.list !== p.id);
      break;
  }
}

function handleError(e) {
  if (e.code === 'unauthorized') {
    store.del(KEY_STORAGE);
    store.del(DATA_STORAGE);
    key = null;
    base = null;
    showKeyScreen('המפתח לא נכון. נסו שוב.');
    return;
  }
  setOffline(true);
}

/** שורה קבועה ושקטה במקום הודעה קופצת כל כמה שניות */
function setOffline(value) {
  const before = offline;
  offline = value;
  paintNet();
  if (before !== value && !base) render();
}
function paintNet() {
  const n = queue.length;
  const slow = waiting();
  const text = offline ? 'אין חיבור כרגע. ' + (n === 0 ? 'אפשר להמשיך כרגיל.'
    : n === 1 ? 'שינוי אחד שמור בטלפון ויישלח לבד.' : `${n} שינויים שמורים בטלפון ויישלחו לבד.`)
    : n === 1 ? 'שינוי אחד מחכה לשליחה.' : `${n} שינויים מחכים לשליחה.`;
  $('netNote').hidden = !offline && !slow;
  if ((offline || slow) && $('netNote').textContent !== text) $('netNote').textContent = text;
}

/* ---------- רשימות ---------- */
const newId = () => (crypto.randomUUID && crypto.randomUUID()) || String(Date.now()) + Math.random();

/** הרשימה שפתוחה עכשיו בטלפון הזה (אם נמחקה — הראשונה) */
function currentListId() {
  const saved = store.get(LIST_STORAGE);
  if (state.lists.some((l) => l.id === saved)) return saved;
  return state.lists.length ? state.lists[0].id : saved;
}

function selectList(id) {
  store.set(LIST_STORAGE, id);
  $('listsDialog').close();
  render();
  window.scrollTo(0, 0);
}

function addList(rawName) {
  const name = String(rawName).trim().replace(/\s+/g, ' ');
  if (!name) return;
  const id = newId();
  store.set(LIST_STORAGE, id);
  write({ action: 'addList', id, name });
  $('listsDialog').close();
}

function renameList(id) {
  const list = state.lists.find((l) => l.id === id);
  if (!list) return;
  const name = (prompt('שם חדש לרשימה:', list.name) || '').trim().replace(/\s+/g, ' ');
  if (!name || name === list.name) return;
  write({ action: 'renameList', id, name });
}

function deleteList(id) {
  const list = state.lists.find((l) => l.id === id);
  if (!list || state.lists.length <= 1) return;
  if (!confirm(`למחוק את הרשימה "${list.name}" וכל הפריטים שבה?\nאי אפשר לבטל את זה.`)) return;
  write({ action: 'deleteList', id });
}

/* ---------- פעולות ---------- */
function addItem(rawName, category, qty, unit, image) {
  const name = String(rawName).trim().replace(/\s+/g, ' ');
  if (!name) return;
  const id = newId();
  const list = currentListId();
  const same = state.items.find((i) => i.list === list && norm(i.name) === norm(name));
  if (same && same.status !== 'bought' && qty === 1 && unit === 'unit') {
    // כבר ברשימה, ולא נבחרה כמות: לא מאפסים את הכמות שכבר נקבעה
    ({ qty, unit } = { qty: same.qty || 1, unit: same.unit || 'unit' });
    toast(`${same.name}: כבר ברשימה`);
  }
  write({ action: 'add', id, name, category, list, qty, unit });
  if (image) setItemImage(same ? same.id : id, image);
}

function setStatus(id, status) { write({ action: status === 'bought' ? 'setBought' : 'setActive', id }); }

function changeCategory(id, category) { write({ action: 'changeCategory', id, category }); }

function setQty(id, qty, unit) { write({ action: 'setQty', id, qty, unit }); }

/* ---------- תמונות ---------- */
const imgCache = new Map();   // id -> { v: גרסה, data: התמונה }
const imgLoading = new Set();
let imgRetry = false;         // תמונה שלא נטענה, לנסות שוב כשיש חיבור

/** התמונה של פריט אם כבר נטענה; אחרת מתחיל לטעון ומחזיר null */
function imageOf(it) {
  if (!it.image) return null;
  const c = imgCache.get(it.id);
  if (c && c.v === it.image) return c.data || null;
  if (!imgLoading.has(it.id)) {
    imgLoading.add(it.id);
    const v = it.image;
    call({ action: 'getImage', id: it.id })
      .then((data) => { imgCache.set(it.id, { v, data: data || '' }); render(); })
      .catch(() => { imgRetry = true; })
      .finally(() => imgLoading.delete(it.id));
  }
  return null;
}

function setItemImage(id, data) {
  write({ action: 'setImage', id, data });
}

/** מקטין תמונה מהטלפון כך שתיכנס לתא אחד בגיליון */
async function compressImage(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const im = new Image();
      im.onload = () => resolve(im);
      im.onerror = reject;
      im.src = url;
    });
    const canvas = document.createElement('canvas');
    let data = '';
    for (const max of [720, 560, 440, 340, 260]) {
      const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      for (const q of [0.72, 0.55, 0.4]) {
        data = canvas.toDataURL('image/jpeg', q);
        if (data.length <= 48000) return data;
      }
    }
    return data.length <= 48000 ? data : null;
  } finally {
    URL.revokeObjectURL(url);
  }
}

function deleteItem(id) {
  write({ action: 'delete', id });
}

function addCategory(rawName) {
  const name = String(rawName).trim().replace(/\s+/g, ' ');
  if (!name || state.categories.includes(name)) return;
  write({ action: 'addCategory', name });
}

function deleteCategory(name) {
  if (name === DEFAULT_CATEGORY) return;
  if (!confirm(`למחוק את הקטגוריה "${name}"?\nפריטים שבה יעברו ל"${DEFAULT_CATEGORY}".`)) return;
  write({ action: 'deleteCategory', name });
}

/** מזיז קטגוריה מקום אחד למעלה (-1) או למטה (+1) */
function moveCategory(name, dir) {
  const cats = orderedCategories();
  const i = cats.indexOf(name);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= cats.length) return;
  [cats[i], cats[j]] = [cats[j], cats[i]];
  write({ action: 'reorderCategories', names: cats });
}

/* ---------- כמות ויחידה ---------- */
const UNITS = [
  { id: 'unit', label: 'יח׳', step: 1 },
  { id: 'kg', label: 'ק״ג', step: 0.5 },
  { id: 'g', label: 'גרם', step: 100 },
  { id: 'l', label: 'ליטר', step: 0.5 },
];
const unitOf = (id) => UNITS.find((u) => u.id === id) || UNITS[0];

/** קורא מספר מהשדה (גם עם פסיק), או null אם לא תקין */
function parseQty(text) {
  const n = Number(String(text).trim().replace(',', '.'));
  return n > 0 ? Math.min(Math.round(n * 1000) / 1000, 99999) : null;
}
const fmtQty = (n) => String(Math.round((Number(n) || 1) * 1000) / 1000);
const qtyLabel = (it) => `${fmtQty(it.qty || 1)} ${unitOf(it.unit).label}`;

/** מחבר בורר כמות (פלוס/מינוס, שדה ויחידה) שבתוך box */
function setupQtyPicker(box, input, select) {
  select.replaceChildren(...UNITS.map((u) => el('option', { value: u.id, textContent: u.label })));
  box.querySelectorAll('.step').forEach((b) => b.addEventListener('click', () => {
    const step = unitOf(select.value).step;
    const cur = parseQty(input.value) || 0;
    const next = Math.round((cur + step * Number(b.dataset.step)) * 1000) / 1000;
    input.value = fmtQty(next > 0 ? next : step);
  }));
  // מעבר בין גרמים לשאר היחידות: מתחילים ממספר הגיוני
  select.addEventListener('change', () => {
    const cur = parseQty(input.value) || 1;
    if (select.value === 'g' && cur < 10) input.value = '100';
    else if (select.value !== 'g' && cur >= 10) input.value = '1';
  });
  input.addEventListener('blur', () => { input.value = fmtQty(parseQty(input.value) || 1); });
}

let qtyEditingId = null;
function openQtyEditor(it) {
  qtyEditingId = it.id;
  $('qtyTitle').textContent = it.name;
  $('qtyEditInput').value = fmtQty(it.qty || 1);
  $('unitEditSelect').value = unitOf(it.unit).id;
  fillPhotoBox();
  $('qtyDialog').showModal();
}

/** אזור התמונה בחלון פרטי הפריט */
function fillPhotoBox() {
  const it = state.items.find((i) => i.id === qtyEditingId);
  if (!it) return;
  const data = imageOf(it);
  $('itemPhoto').hidden = !data;
  if (data) $('itemPhoto').src = data;
  const c = imgCache.get(it.id);
  $('itemPhotoLoading').hidden = !(it.image && !(c && c.v === it.image));
  $('itemPhotoBtnText').textContent = it.image ? 'החלפת התמונה' : 'הוספת תמונה';
  $('itemPhotoDel').hidden = !it.image;
}

/* ---------- תצוגה ---------- */
/** סדר הקטגוריות לתצוגה, כפי שנקבע במסך הקטגוריות */
function orderedCategories() {
  const cats = state.categories.slice();
  if (!cats.includes(DEFAULT_CATEGORY)) cats.push(DEFAULT_CATEGORY);
  return cats;
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  children.forEach((c) => node.append(c));
  return node;
}

/** אייקון מתוך הסט שבראש index.html */
function icon(id) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'ico');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#' + id);
  svg.append(use);
  return svg;
}

function iconButton(iconId, label, onClick, extraClass = '') {
  const b = el('button', { className: 'icon-btn ' + extraClass, type: 'button' }, icon(iconId));
  b.setAttribute('aria-label', label);
  b.title = label;
  b.addEventListener('click', onClick);
  return b;
}

/* ---------- צבע לכל קטגוריה (כמו מכסה של צנצנת) ---------- */
const CATEGORY_COLORS = {
  'פירות וירקות': '#5f9a2e',
  'מוצרי חלב': '#3a6fc8',
  'לחם ומאפים': '#c98a12',
  'בשר ודגים': '#d2513a',
  'מזון יבש': '#8e4ea0',
  'ניקיון וטואלטיקה': '#1f8f8a',
  [DEFAULT_CATEGORY]: '#6b7a8c',
};
const SPARE_COLORS = ['#c9507a', '#2f8f5b', '#4a5fc0', '#b0702a', '#167f9c', '#9a5a3c', '#7a6ab8'];

function catColor(name) {
  if (CATEGORY_COLORS[name]) return CATEGORY_COLORS[name];
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return SPARE_COLORS[h % SPARE_COLORS.length];
}

function categorySelect(selected, className) {
  const sel = el('select', { className });
  orderedCategories().forEach((c) => sel.append(el('option', { value: c, textContent: c, selected: c === selected })));
  return sel;
}

/** צובע את בורר הקטגוריה שבטופס ההוספה לפי הקטגוריה שנבחרה */
function paintCatPick() {
  $('catPick').style.setProperty('--c', catColor($('catSelect').value));
}

/** שורת פריט: עיגול סימון, שם, ותגית קטגוריה */
function itemButton(it) {
  return el('button', { className: 'item-name', type: 'button' },
    el('span', { className: 'tick' }, icon('i-check')),
    el('span', { className: 'item-text', textContent: it.name }));
}

const ticking = new Set();    // פריטים שסומנו עכשיו והשורה שלהם עוד מחליקה החוצה
let choosingSince = 0;        // מתי נפתח בורר קטגוריה בתוך הרשימה
let renderLater = 0;

function render() {
  // לא בונים מחדש באמצע החלקה, או כשבורר קטגוריה פתוח (זה היה סוגר אותו)
  const choosing = Date.now() - choosingSince < 15000;
  if (ticking.size || choosing) {
    clearTimeout(renderLater);
    if (!ticking.size) renderLater = setTimeout(render, 1000);
    return;
  }
  shown = JSON.stringify(state);
  paintNet();
  const cats = orderedCategories();
  const listId = currentListId();
  // (אם השרת עוד לא מכיר רשימות — מציגים הכול, כמו פעם)
  const inList = state.lists.length ? state.items.filter((i) => i.list === listId) : state.items;

  // שם הרשימה בכותרת
  const cur = state.lists.find((l) => l.id === listId);
  $('listName').textContent = cur ? cur.name : 'רשימת קניות';
  document.title = cur ? cur.name : 'רשימת קניות';

  // בחירה וניהול של רשימות
  $('listsList').replaceChildren(...state.lists.map((l) => {
    const count = state.items.filter((i) => i.list === l.id && i.status !== 'bought').length;
    const pick = el('button', { className: 'list-pick' + (l.id === listId ? ' current' : ''), type: 'button' },
      el('span', { className: 'mark' }, icon('i-check')),
      el('span', { textContent: l.name }),
      el('span', { className: 'n', textContent: count === 0 ? 'ריקה' : count === 1 ? 'פריט אחד' : `${count} פריטים` }));
    if (l.id === listId) pick.setAttribute('aria-current', 'true');
    pick.addEventListener('click', () => selectList(l.id));
    const edit = iconButton('i-pencil', `שינוי השם של ${l.name}`, () => renameList(l.id));
    const del = iconButton('i-trash', `מחיקת הרשימה ${l.name}`, () => deleteList(l.id), 'danger');
    del.disabled = state.lists.length <= 1;
    return el('li', {}, pick, edit, del);
  }));

  // תפריט הקטגוריות בטופס ההוספה (שומר את הבחירה הנוכחית)
  const catSelect = $('catSelect');
  if ([...catSelect.options].map((o) => o.value).join('\n') !== cats.join('\n')) {
    const current = (catChosen || $('itemInput').value) ? catSelect.value : usualCategory();
    catSelect.replaceChildren(...cats.map((c) => el('option', { value: c, textContent: c })));
    catSelect.value = cats.includes(current) ? current : DEFAULT_CATEGORY;
    paintCatPick();
  }

  // הרשימה: מדף לכל קטגוריה
  const active = inList.filter((i) => i.status !== 'bought');
  const list = $('list');
  list.replaceChildren();
  $('tapHint').hidden = active.length === 0;
  if (!base && !active.length) {
    list.append(el('p', { className: 'empty' }, offline ? 'הרשימה תופיע כשיהיה חיבור.' : 'טוענים את הרשימה…'));
  } else if (active.length === 0) {
    list.append(el('p', { className: 'empty' },
      el('strong', { textContent: 'הרשימה ריקה' }),
      'מה צריך? הקלידו למעלה ולחצו "הוספה".'));
  }
  const known = new Set(cats);
  cats.forEach((cat) => {
    const inCat = active
      .filter((i) => (known.has(i.category) ? i.category : DEFAULT_CATEGORY) === cat)
      .sort((a, b) => a.name.localeCompare(b.name, 'he'));
    if (!inCat.length) return;
    const ul = el('ul');
    inCat.forEach((it) => {
      const li = el('li', { className: 'item' });
      const nameBtn = itemButton(it);
      nameBtn.addEventListener('click', () => {
        if (li.classList.contains('ticked')) return;
        // נשמר מיד; על המסך מסמנים במקום, ורק אז השורה מחליקה החוצה
        li.classList.add('ticked');
        ticking.add(it.id);
        setStatus(it.id, 'bought');
        setTimeout(() => li.classList.add('leaving'), 380);
        setTimeout(() => { ticking.delete(it.id); render(); }, 700);
      });
      const sel = categorySelect(known.has(it.category) ? it.category : DEFAULT_CATEGORY, 'item-cat');
      sel.setAttribute('aria-label', `הקטגוריה של ${it.name}`);
      sel.addEventListener('pointerdown', () => { choosingSince = Date.now(); });
      sel.addEventListener('blur', () => { choosingSince = 0; });
      sel.addEventListener('change', () => { choosingSince = 0; changeCategory(it.id, sel.value); });
      const qtyBtn = el('button', { className: 'item-qty', type: 'button', textContent: qtyLabel(it) });
      qtyBtn.setAttribute('aria-label', `${it.name}: ${qtyLabel(it)}, שינוי כמות`);
      qtyBtn.addEventListener('click', () => openQtyEditor(it));
      const row = el('div', { className: 'item-row' }, nameBtn);
      if (it.image) {
        const data = imageOf(it);
        const thumb = el('button', { className: 'item-thumb', type: 'button' }, data ? el('img', { src: data, alt: '' }) : icon('i-camera'));
        thumb.setAttribute('aria-label', `התמונה של ${it.name}`);
        thumb.addEventListener('click', () => openQtyEditor(it));
        row.append(thumb);
      }
      row.append(qtyBtn, el('span', { className: 'item-cat-wrap' }, sel, icon('i-chevron-down')));
      li.append(row);
      ul.append(li);
    });
    const section = el('section', { className: 'shelf' },
      el('h2', { className: 'shelf-label' },
        el('span', { className: 'dot' }),
        cat),
      ul);
    section.style.setProperty('--c', catColor(cat));
    list.append(section);
  });

  // נקנו (החדשים למעלה; בלי צבע — צבע שייך רק למה שעוד צריך)
  const bought = inList.filter((i) => i.status === 'bought').sort((a, b) => b.updated - a.updated);
  $('boughtCount').textContent = bought.length ? `(${bought.length})` : '';
  $('boughtBox').hidden = bought.length === 0;
  $('boughtList').replaceChildren(...bought.map((it) => {
    const back = itemButton(it);
    back.title = 'החזרה לרשימה';
    back.setAttribute('aria-label', `${it.name}: החזרה לרשימה`);
    back.append(el('span', { className: 'item-qty-text', textContent: qtyLabel(it) }));
    back.addEventListener('click', () => setStatus(it.id, 'active'));
    const del = iconButton('i-trash', `מחיקת ${it.name}`, () => deleteItem(it.id), 'danger');
    return el('li', {}, back, del);
  }));

  if ($('qtyDialog').open) fillPhotoBox();

  // ניהול קטגוריות
  $('catsList').replaceChildren(...cats.map((c, idx) => {
    const name = el('span', { className: 'cat-row-name' }, el('span', { className: 'dot' }), c);
    name.style.setProperty('--c', catColor(c));
    const li = el('li', { className: 'cat-row' }, name);
    const up = iconButton('i-chevron-up', `הזזת ${c} למעלה`, () => moveCategory(c, -1));
    up.disabled = idx === 0;
    const down = iconButton('i-chevron-down', `הזזת ${c} למטה`, () => moveCategory(c, 1));
    down.disabled = idx === cats.length - 1;
    li.append(up, down);
    if (c === DEFAULT_CATEGORY) {
      li.append(el('span', { className: 'fixed', textContent: 'קבועה' }));
    } else {
      li.append(iconButton('i-trash', `מחיקת הקטגוריה ${c}`, () => deleteCategory(c), 'danger'));
    }
    return li;
  }));
}

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3000);
}

/* ---------- מסכים ---------- */
function showKeyScreen(error) {
  $('mainScreen').hidden = true;
  $('keyScreen').hidden = false;
  $('keyError').hidden = !error;
  $('keyError').textContent = error || '';
}

function showMain() {
  $('keyScreen').hidden = true;
  $('mainScreen').hidden = false;
  rebuild();
  render();
  sync();
}

/* ---------- אירועים ---------- */
$('keyForm').addEventListener('submit', (e) => {
  e.preventDefault();
  key = $('keyInput').value.trim();
  if (!key) return;
  store.set(KEY_STORAGE, key);
  showMain();
});

// זיכרון קטגוריה: בזמן ההקלדה, אם הפריט כבר הופיע בעבר — הקטגוריה שלו נבחרת לבד.
// לפריט חדש חוזרים לקטגוריה הרגילה, כדי שלא יקבל את זו של הפריט הקודם.
let catChosen = false;    // נבחרה ביד עבור הפריט שמקלידים עכשיו
const usualCategory = () => {
  const last = store.get(LAST_CAT_STORAGE);
  return state.categories.includes(last) ? last : DEFAULT_CATEGORY;
};
$('itemInput').addEventListener('input', (e) => {
  if (catChosen) return;
  const remembered = state.memory[norm(e.target.value)];
  $('catSelect').value = state.categories.includes(remembered) ? remembered : usualCategory();
  paintCatPick();
});

$('catSelect').addEventListener('change', (e) => { catChosen = true; store.set(LAST_CAT_STORAGE, e.target.value); paintCatPick(); });

$('addForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('itemInput');
  addItem(input.value, $('catSelect').value, parseQty($('qtyInput').value) || 1, $('unitSelect').value, pendingAddImage);
  setAddImage(null);
  catChosen = false;
  input.value = '';
  $('qtyInput').value = '1';
  $('unitSelect').value = 'unit';
  input.focus();
});

setupQtyPicker($('addQty'), $('qtyInput'), $('unitSelect'));
setupQtyPicker($('editQty'), $('qtyEditInput'), $('unitEditSelect'));
$('qtyClose').addEventListener('click', () => $('qtyDialog').close());

// תמונות: אותו בורר קבצים משמש גם לטופס ההוספה וגם לפריט קיים
let photoTarget = null;   // 'add' או מזהה של פריט
let pendingAddImage = null;
function setAddImage(data) {
  pendingAddImage = data;
  $('addPhotoPreview').hidden = !data;
  if (data) $('addPhotoPreview').src = data;
  $('addPhotoBtn').classList.toggle('has-photo', !!data);
  $('addPhotoBtn').setAttribute('aria-label', data ? 'החלפת התמונה שצורפה' : 'צירוף תמונה');
}
function pickPhoto(target) {
  photoTarget = target;
  $('photoInput').value = '';
  $('photoInput').click();
}
$('addPhotoBtn').addEventListener('click', () => pickPhoto('add'));
$('itemPhotoBtn').addEventListener('click', () => pickPhoto(qtyEditingId));
$('itemPhotoDel').addEventListener('click', () => {
  if (!confirm('להסיר את התמונה?')) return;
  setItemImage(qtyEditingId, '');
  fillPhotoBox();
});
$('photoInput').addEventListener('change', async () => {
  const file = $('photoInput').files[0];
  if (!file) return;
  let data = null;
  try { data = await compressImage(file); } catch (e) {}
  if (!data) { toast('לא הצלחנו לפתוח את התמונה'); return; }
  if (photoTarget === 'add') setAddImage(data);
  else if (photoTarget) { setItemImage(photoTarget, data); fillPhotoBox(); }
});
$('qtyForm').addEventListener('submit', (e) => {
  e.preventDefault();
  if (qtyEditingId) setQty(qtyEditingId, parseQty($('qtyEditInput').value) || 1, $('unitEditSelect').value);
  $('qtyDialog').close();
});

$('listBtn').addEventListener('click', () => $('listsDialog').showModal());
$('listsClose').addEventListener('click', () => $('listsDialog').close());
$('listAddForm').addEventListener('submit', (e) => {
  e.preventDefault();
  addList($('listInput').value);
  $('listInput').value = '';
});

$('catsBtn').addEventListener('click', () => $('catsDialog').showModal());
$('catsClose').addEventListener('click', () => $('catsDialog').close());
$('catAddForm').addEventListener('submit', (e) => {
  e.preventDefault();
  addCategory($('catInput').value);
  $('catInput').value = '';
});

// נגיעה מחוץ לחלון סוגרת אותו, כמו ה-✕
document.querySelectorAll('dialog').forEach((d) => d.addEventListener('click', (e) => {
  if (e.target === d && e.clientY < d.getBoundingClientRect().top) d.close();
}));

document.addEventListener('visibilitychange', wake);
window.addEventListener('online', wake);
setInterval(sync, POLL_MS);

/* ---------- הפעלה ---------- */
(function start() {
  // אפשר להיכנס עם קישור שמכיל את המפתח: .../#k=המפתח (שומר אותו ומנקה מהכתובת)
  const m = location.hash.match(/k=([^&]+)/);
  if (m) {
    key = decodeURIComponent(m[1]);
    store.set(KEY_STORAGE, key);
    history.replaceState(null, '', location.pathname + location.search);
  }
  if (API_URL.startsWith('PASTE')) {
    showKeyScreen('עדיין לא הוגדרה כתובת השרת בקובץ app.js');
    return;
  }
  queue.forEach((op) => { stamp(op.payload); keep(op); });   // שינויים שנשארו מהגרסה הקודמת
  if (key) showMain(); else showKeyScreen();

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
