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

const $ = (id) => document.getElementById(id);
const norm = (s) => String(s).trim().replace(/\s+/g, ' ').toLowerCase();

/* ---------- אחסון מקומי (עם הגנה במקרה שהדפדפן חוסם) ---------- */
const store = {
  get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch (e) {} },
  del(k) { try { localStorage.removeItem(k); } catch (e) {} },
};

let state = { items: [], categories: [DEFAULT_CATEGORY], memory: {}, lists: [] };
let key = store.get(KEY_STORAGE);
let pendingWrites = 0;   // כמה שמירות עדיין בדרך לשרת
let writeCounter = 0;    // עולה בכל שמירה, כדי לזהות רענון שהתיישן
let writeChain = Promise.resolve();

/* ---------- תקשורת עם השרת ---------- */
async function call(payload) {
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // בלי בקשת preflight
    body: JSON.stringify({ key, ...payload }),
  });
  const json = await res.json();
  if (!json.ok) {
    const err = new Error(json.error || 'error');
    err.code = json.error;
    throw err;
  }
  return payload.action === 'getImage' ? json.image : json.data;
}

async function refresh() {
  if (!key || pendingWrites > 0 || document.hidden) return;
  const startedAt = writeCounter;
  try {
    const data = await call({ action: 'get' });
    if (pendingWrites === 0 && startedAt === writeCounter) apply(data);
  } catch (e) {
    handleError(e, false);
  }
}

/** משנה מקומית מיד, ושולח לשרת ברקע (לפי הסדר) */
function write(payload, localChange) {
  localChange();
  render();
  pendingWrites++;
  writeCounter++;
  writeChain = writeChain.then(async () => {
    try {
      const data = await call(payload);
      pendingWrites--;
      if (pendingWrites === 0) apply(data);
    } catch (e) {
      pendingWrites--;
      handleError(e, true);
      if (pendingWrites === 0) refresh();
    }
  });
}

function apply(data) {
  // תמונה שצירפנו מהטלפון הזה כבר שמורה אצלנו — רק מעדכנים לה את הגרסה של השרת
  data.items.forEach((it) => {
    const c = imgCache.get(it.id);
    if (c && it.image && c.v.startsWith('local')) c.v = it.image;
  });
  state = data;
  if (!state.categories.includes(DEFAULT_CATEGORY)) state.categories.push(DEFAULT_CATEGORY);
  if (!state.lists) state.lists = [];
  render();
}

function handleError(e, wasSaving) {
  if (e.code === 'unauthorized') {
    store.del(KEY_STORAGE);
    key = null;
    showKeyScreen('המפתח לא נכון. נסו שוב.');
    return;
  }
  toast(wasSaving ? 'השמירה נכשלה — בדקו חיבור לאינטרנט' : 'אין חיבור לשרת');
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
  write({ action: 'addList', id, name }, () => { state.lists.push({ id, name }); });
  $('listsDialog').close();
}

function renameList(id) {
  const list = state.lists.find((l) => l.id === id);
  if (!list) return;
  const name = (prompt('שם חדש לרשימה:', list.name) || '').trim().replace(/\s+/g, ' ');
  if (!name || name === list.name) return;
  write({ action: 'renameList', id, name }, () => { list.name = name; });
}

function deleteList(id) {
  const list = state.lists.find((l) => l.id === id);
  if (!list || state.lists.length <= 1) return;
  if (!confirm(`למחוק את הרשימה "${list.name}" וכל הפריטים שבה?\nאי אפשר לבטל את זה.`)) return;
  write({ action: 'deleteList', id }, () => {
    state.lists = state.lists.filter((l) => l.id !== id);
    state.items = state.items.filter((i) => i.list !== id);
  });
}

/* ---------- פעולות ---------- */
function addItem(rawName, category, qty, unit, image) {
  const name = String(rawName).trim().replace(/\s+/g, ' ');
  if (!name) return;
  const id = newId();
  const list = currentListId();
  const same = state.items.find((i) => i.list === list && norm(i.name) === norm(name));
  if (image) setTimeout(() => setItemImage(same ? same.id : id, image), 0);
  write({ action: 'add', id, name, category, list, qty, unit }, () => {
    const existing = state.items.find((i) => i.list === list && norm(i.name) === norm(name));
    if (existing) Object.assign(existing, { category, qty, unit, status: 'active', updated: Date.now() });
    else state.items.push({ id, name, category, qty, unit, status: 'active', updated: Date.now(), list });
    state.memory[norm(name)] = category;
  });
}

function setStatus(id, status) {
  write({ action: status === 'bought' ? 'setBought' : 'setActive', id }, () => {
    const it = state.items.find((i) => i.id === id);
    if (it) Object.assign(it, { status, updated: Date.now() });
  });
}

function changeCategory(id, category) {
  write({ action: 'changeCategory', id, category }, () => {
    const it = state.items.find((i) => i.id === id);
    if (it) { it.category = category; state.memory[norm(it.name)] = category; }
  });
}

function setQty(id, qty, unit) {
  write({ action: 'setQty', id, qty, unit }, () => {
    const it = state.items.find((i) => i.id === id);
    if (it) Object.assign(it, { qty, unit });
  });
}

/* ---------- תמונות ---------- */
const imgCache = new Map();   // id -> { v: גרסה, data: התמונה }
const imgLoading = new Set();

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
      .catch(() => {})
      .finally(() => imgLoading.delete(it.id));
  }
  return null;
}

function setItemImage(id, data) {
  write({ action: 'setImage', id, data }, () => {
    const it = state.items.find((i) => i.id === id);
    if (!it) return;
    it.image = data ? 'local' + Date.now() : '';
    if (data) imgCache.set(id, { v: it.image, data });
    else imgCache.delete(id);
  });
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
  write({ action: 'delete', id }, () => {
    state.items = state.items.filter((i) => i.id !== id);
  });
}

function addCategory(rawName) {
  const name = String(rawName).trim().replace(/\s+/g, ' ');
  if (!name || state.categories.includes(name)) return;
  write({ action: 'addCategory', name }, () => {
    state.categories.push(name);
  });
}

function deleteCategory(name) {
  if (name === DEFAULT_CATEGORY) return;
  if (!confirm(`למחוק את הקטגוריה "${name}"?\nפריטים שבה יעברו ל"${DEFAULT_CATEGORY}".`)) return;
  write({ action: 'deleteCategory', name }, () => {
    state.categories = state.categories.filter((c) => c !== name);
    state.items.forEach((i) => { if (i.category === name) i.category = DEFAULT_CATEGORY; });
  });
}

/** מזיז קטגוריה מקום אחד למעלה (-1) או למטה (+1) */
function moveCategory(name, dir) {
  const cats = orderedCategories();
  const i = cats.indexOf(name);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= cats.length) return;
  [cats[i], cats[j]] = [cats[j], cats[i]];
  write({ action: 'reorderCategories', names: cats }, () => { state.categories = cats; });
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

function render() {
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
  const current = catSelect.value || store.get(LAST_CAT_STORAGE) || DEFAULT_CATEGORY;
  catSelect.replaceChildren(...cats.map((c) => el('option', { value: c, textContent: c })));
  catSelect.value = cats.includes(current) ? current : DEFAULT_CATEGORY;
  paintCatPick();

  // הרשימה: מדף לכל קטגוריה
  const active = inList.filter((i) => i.status !== 'bought');
  const list = $('list');
  list.replaceChildren();
  $('tapHint').hidden = active.length === 0;
  if (active.length === 0) {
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
        // מסמנים במקום, ורק אז השורה מחליקה החוצה
        li.classList.add('ticked');
        setTimeout(() => li.classList.add('leaving'), 380);
        setTimeout(() => setStatus(it.id, 'bought'), 700);
      });
      const sel = categorySelect(known.has(it.category) ? it.category : DEFAULT_CATEGORY, 'item-cat');
      sel.setAttribute('aria-label', `הקטגוריה של ${it.name}`);
      sel.addEventListener('change', () => changeCategory(it.id, sel.value));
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
  render();
  refresh();
}

/* ---------- אירועים ---------- */
$('keyForm').addEventListener('submit', (e) => {
  e.preventDefault();
  key = $('keyInput').value.trim();
  if (!key) return;
  store.set(KEY_STORAGE, key);
  showMain();
});

// זיכרון קטגוריה: בזמן ההקלדה, אם הפריט כבר הופיע בעבר — הקטגוריה שלו נבחרת לבד
$('itemInput').addEventListener('input', (e) => {
  const remembered = state.memory[norm(e.target.value)];
  if (remembered && state.categories.includes(remembered)) { $('catSelect').value = remembered; paintCatPick(); }
});

$('catSelect').addEventListener('change', (e) => { store.set(LAST_CAT_STORAGE, e.target.value); paintCatPick(); });

$('addForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const input = $('itemInput');
  addItem(input.value, $('catSelect').value, parseQty($('qtyInput').value) || 1, $('unitSelect').value, pendingAddImage);
  setAddImage(null);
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

document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
setInterval(refresh, POLL_MS);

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
  if (key) showMain(); else showKeyScreen();

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
