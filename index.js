/**
 * Starkit Lorebooks — many lorebooks per chat, sorted into folders, with
 * Smart recall for every connected lorebook.
 *
 *   Attach    any number of lorebooks to a chat, one by one or a whole folder
 *             at a time. They are saved in the chat's metadata, so a branch
 *             (or a copy) of the chat keeps them.
 *   Folders   sort all your lorebooks into folders. A folder attached to a
 *             chat brings every book in it, also ones you add to it later.
 *   Smart     instead of waiting for an exact keyword, every entry of a book
 *             in Smart mode is scored against the recent messages (the same
 *             scoring Memory Clusters uses for memories) and the best ones are
 *             sent. This works for books attached here and, if you want, for
 *             the chat, character, global and persona lorebooks SillyTavern
 *             connects itself.
 *
 * How Smart recall hooks in: right before SillyTavern's World Info scan,
 * SillyTavern hands extensions the entries of every connected book
 * (WORLDINFO_ENTRIES_LOADED). Entries of Smart books are taken out of the
 * scan, ranked here, and the best ones are put back as always-on entries, so
 * SillyTavern still places them where each entry says (position, depth,
 * order, budget) like any other lorebook entry.
 *
 * AGPL-3.0
 */

import { sendSummarizerRequest, SOURCE, populateProfileDropdown } from './connectionutil.js';
import * as Smart from './smartrecall.js';

const MODULE = 'starkit_lorebooks';
const LOG = '[StarkitLorebooks]';
const TITLE = 'Starkit Lorebooks';
const MODE = Object.freeze({ SMART: 'smart', KEYWORD: 'keyword' });
const SOURCES = Object.freeze(['attached', 'chat', 'character', 'global', 'persona']);
const SOURCE_LABEL = Object.freeze({
    attached: 'Attached here',
    chat: 'Chat lorebook',
    character: 'Character lorebook',
    global: 'Global lorebook',
    persona: 'Persona lorebook',
});
const POOL_OF = Object.freeze({ global: 'globalLore', character: 'characterLore', chat: 'chatLore', persona: 'personaLore' });

const TUNING = Object.freeze({
    historyKeep: 12,         // replies of "what was sent" kept per chat
    chatRecordsKeep: 500,    // chats remembered for branch transfer
    tagTimeout: 180_000,     // ms before a smart-tag request gives up
    tagContentMax: 1500,     // characters of an entry sent to the tag model
});

const DEFAULT_TAG_SYSTEM_PROMPT =
    'You label lorebook entries for a story so a search tool can find the right entry at the right time. ' +
    'You reply with valid JSON only: no preamble, no commentary, no markdown.';

const DEFAULT_TAG_PROMPT = `<topics_in_use>
{{topics}}
</topics_in_use>

<entries>
{{entries}}
</entries>

For every entry above, write:
- id: the entry's id, exactly as given.
- importance: 1 to 10, how much the story needs this entry when its subject comes up. 1-3 small flavor; 4-6 useful background; 7-8 major people, places, rules or events; 9-10 core facts the story depends on.
- topic: the part of the world it belongs to, as a short name of 2-4 words (for example "Royal court", "Magic system", "Harbor district"). Use the same topic name for entries that belong together, and reuse a name from topics_in_use whenever it fits.
- aliases: other names, nicknames, titles or short descriptions the story might use for the entry's subject (for example "the old king", "His Majesty"). Up to 6. Leave out the names already in the entry's keys.
- keywords: 3-8 search words a later scene might use when this entry matters, including synonyms and related words (for example "sword, blade, weapon").

Reply with a JSON array, one object per entry, like this:
[{"id":"12","importance":6,"topic":"Harbor district","aliases":["the docks"],"keywords":["ship","pier","sailor"]}]`;

const DEFAULT_WEIGHTS = Object.freeze({ relevance: 1.0, names: 0.9, topic: 0.4, importance: 0.4, continuity: 0.3 });

const defaultSettings = Object.freeze({
    enabled: true,
    folders: [],                 // [{ id, name, books: [bookName] }]
    bookModes: {},               // bookName -> 'smart' | 'keyword'
    defaultMode: MODE.SMART,
    smartSources: { attached: true, chat: true, character: true, global: true, persona: true },
    topK: 8,                     // most Smart entries sent per reply, for all books together
    maxPerBook: 0,               // most from one book (0 = no limit)
    maxWords: 0,                 // most words of Smart entries per reply (0 = no limit)
    queryMessages: 4,            // recent messages the entries are scored against
    minRelevance: 0.15,          // an entry that isn't named needs at least this much word overlap
    keywordAlways: false,        // entries whose key is named are sent even past the limit
    continuityTurns: 3,          // replies an entry (and its topic) stays "in play"
    weights: { ...DEFAULT_WEIGHTS },

    // Smart tags
    connectionSource: SOURCE.DEFAULT,
    connectionProfileId: '',
    summarizerResponseLength: 0,
    tagChunk: 10,
    tagSystemPrompt: DEFAULT_TAG_SYSTEM_PROMPT,
    tagPrompt: DEFAULT_TAG_PROMPT,

    // Branch transfer backup: chat id -> what was attached
    chatRecords: {},
});

// ─── Small helpers ───────────────────────────────────────────────────

const ctx = () => SillyTavern.getContext();
const log = (...a) => console.log(LOG, ...a);

function notify(type, msg, opts = {}) {
    try { toastr[type](msg, TITLE, opts); } catch { console.log(LOG, msg); }
}

function esc(t) {
    return String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function hashText(t) {
    let h = 5381;
    const s = String(t || '');
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
}

function fill(tpl, vars) {
    return String(tpl || '').replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? vars[k] : m));
}

function wordCount(t) {
    return Smart.words(t).length;
}

function withTimeout(p, ms, what) {
    let timer;
    return Promise.race([p, new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${what} timed out`)), ms); })])
        .finally(() => clearTimeout(timer));
}

function newId() {
    return `f${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

// ─── Settings ────────────────────────────────────────────────────────

function getSettings() {
    const { extensionSettings } = ctx();
    if (!extensionSettings[MODULE]) extensionSettings[MODULE] = structuredClone(defaultSettings);
    const s = extensionSettings[MODULE];
    for (const [k, v] of Object.entries(defaultSettings)) {
        if (s[k] === undefined) s[k] = structuredClone(v);
        else if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length) {
            for (const [k2, v2] of Object.entries(v)) if (s[k][k2] === undefined) s[k][k2] = v2;
        }
    }
    if (!Array.isArray(s.folders)) s.folders = [];
    return s;
}

function saveSettings() {
    ctx().saveSettingsDebounced();
}

function getPath(obj, path) {
    return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

function setPath(obj, path, value) {
    const keys = path.split('.');
    const last = keys.pop();
    const target = keys.reduce((o, k) => (o[k] ??= {}), obj);
    target[last] = value;
}

// ─── Lorebooks and folders ───────────────────────────────────────────

function allBooks() {
    try { return ctx().getWorldInfoNames?.() || []; } catch { return []; }
}

function bookExists(name) {
    return allBooks().includes(name);
}

function bookMode(name) {
    const s = getSettings();
    return s.bookModes[name] || s.defaultMode || MODE.SMART;
}

function folderById(id) {
    return getSettings().folders.find(f => f.id === id) || null;
}

function folderOfBook(name) {
    return getSettings().folders.find(f => f.books.includes(name)) || null;
}

/** Put a book in a folder (a book is in one folder at most). folderId '' = unsorted. */
function moveBookToFolder(name, folderId) {
    const s = getSettings();
    for (const f of s.folders) f.books = f.books.filter(b => b !== name);
    const target = folderById(folderId);
    if (target) {
        target.books.push(name);
        target.books.sort((a, b) => a.localeCompare(b));
    }
    saveSettings();
}

function openInEditor(name) {
    const idx = allBooks().indexOf(name);
    if (idx === -1) return false;
    const drawer = $('#WI-SP-button .drawer-toggle, #WIDrawerIcon').first();
    const content = $('#WorldInfo');
    if (content.length && !content.hasClass('openDrawer')) drawer.trigger('click');
    $('#world_editor_select').val(idx).trigger('change');
    return true;
}

// ─── This chat's attachments ─────────────────────────────────────────

function hasChat() {
    try { return !!ctx().getCurrentChatId?.(); } catch { return false; }
}

function chatId() {
    try { return ctx().getCurrentChatId?.() || ''; } catch { return ''; }
}

/** The chat's own record, in its metadata (so it travels with branches and copies). */
function chatState(create = false) {
    const meta = ctx().chatMetadata;
    if (!meta || !hasChat()) return null;
    if (!meta[MODULE] && create) meta[MODULE] = { books: [], folders: [], muted: [], history: [] };
    const st = meta[MODULE];
    if (st) {
        for (const k of ['books', 'folders', 'muted', 'history']) if (!Array.isArray(st[k])) st[k] = [];
    }
    return st || null;
}

async function saveChatState() {
    await ctx().saveMetadata();
    recordChat();
}

/** Keep a copy of what this chat has, so a branch can find it even if its metadata didn't come along. */
function recordChat() {
    const id = chatId();
    const st = chatState();
    if (!id || !st) return;
    const s = getSettings();
    s.chatRecords[id] = { books: [...st.books], folders: [...st.folders], muted: [...st.muted], at: Date.now() };
    const ids = Object.keys(s.chatRecords);
    if (ids.length > TUNING.chatRecordsKeep) {
        ids.sort((a, b) => (s.chatRecords[a].at || 0) - (s.chatRecords[b].at || 0));
        for (const old of ids.slice(0, ids.length - TUNING.chatRecordsKeep)) delete s.chatRecords[old];
    }
    saveSettings();
}

/**
 * Every lorebook attached to this chat: books attached one by one, then the
 * books of attached folders. A book from a folder can be switched off for this
 * chat only ("muted").
 * @returns {{name:string, folderId:string|null, direct:boolean, muted:boolean}[]}
 */
function attachedBooks(st = chatState()) {
    if (!st) return [];
    const out = new Map();
    for (const name of st.books) out.set(name, { name, folderId: folderOfBook(name)?.id || null, direct: true, muted: false });
    for (const fid of st.folders) {
        const f = folderById(fid);
        if (!f) continue;
        for (const name of f.books) {
            if (out.has(name)) continue;
            out.set(name, { name, folderId: fid, direct: false, muted: st.muted.includes(name) });
        }
    }
    return [...out.values()];
}

function activeAttachedBooks() {
    return attachedBooks().filter(b => !b.muted && bookExists(b.name));
}

async function attachBook(name) {
    const st = chatState(true);
    if (!st || !name) return;
    if (!st.books.includes(name)) st.books.push(name);
    st.muted = st.muted.filter(b => b !== name);
    await saveChatState();
}

async function detachBook(name) {
    const st = chatState();
    if (!st) return;
    st.books = st.books.filter(b => b !== name);
    await saveChatState();
}

async function attachFolder(id) {
    const st = chatState(true);
    if (!st || !folderById(id)) return;
    if (!st.folders.includes(id)) st.folders.push(id);
    await saveChatState();
}

async function detachFolder(id) {
    const st = chatState();
    if (!st) return;
    st.folders = st.folders.filter(f => f !== id);
    const f = folderById(id);
    if (f) st.muted = st.muted.filter(b => !f.books.includes(b));
    await saveChatState();
}

async function setMuted(name, muted) {
    const st = chatState();
    if (!st) return;
    st.muted = st.muted.filter(b => b !== name);
    if (muted) st.muted.push(name);
    await saveChatState();
}

// ─── Branch transfer ─────────────────────────────────────────────────
//
// SillyTavern copies a chat's metadata into a branch, so what is attached
// normally comes along on its own. As a backup, every chat's attachments are
// also kept in the settings: a branch that arrives without them (an older
// SillyTavern, or a branch made while this extension was off) takes them from
// the chat it was branched from.

async function onChatChanged() {
    lastScan = null;
    pendingPicks = null;
    const id = chatId();
    if (!id) { renderAll(); return; }
    const s = getSettings();
    const meta = ctx().chatMetadata || {};
    const parent = meta.main_chat;
    const known = !!s.chatRecords[id];

    if (!meta[MODULE] && parent && parent !== id) {
        const rec = s.chatRecords[parent];
        if (rec && (rec.books?.length || rec.folders?.length)) {
            meta[MODULE] = { books: [...rec.books], folders: [...rec.folders], muted: [...(rec.muted || [])], history: [] };
            await ctx().saveMetadata();
            const n = attachedBooks().length;
            notify('info', `This branch took ${n} ${n === 1 ? 'lorebook' : 'lorebooks'} from the chat it was branched from.`, { timeOut: 4000 });
        }
    } else if (meta[MODULE] && parent && parent !== id && !known) {
        const n = attachedBooks().length;
        if (n) notify('info', `This branch kept its ${n} attached ${n === 1 ? 'lorebook' : 'lorebooks'}.`, { timeOut: 3000 });
    }
    // A branch from an earlier message: forget what was sent after that point.
    const st = chatState();
    if (st?.history?.length) {
        const len = ctx().chat?.length || 0;
        st.history = st.history.filter(h => (h.mes ?? 0) < len);
    }
    if (st) recordChat();
    renderAll();
    scheduleQuietScan();
}

// ─── Smart recall ────────────────────────────────────────────────────

let genInfo = null;        // the generation running now: { type, dryRun }
let lastScan = null;       // the latest scan, for the panel and Preview
let pendingPicks = null;   // what this reply was sent, kept once the reply arrives

function entryKey(e) {
    return `${e.world}::${e.uid}`;
}

function hasContent(e) {
    return !!String(e?.content || '').trim();
}

/** Entries Smart recall ranks. Always-on, switched-off, vector and Memory Clusters entries are left to SillyTavern. */
function isSmartCandidate(e) {
    return !!e && !e.memClusters && !e.disable && !e.constant && !e.vectorized && hasContent(e) && bookMode(e.world) === MODE.SMART;
}

function currentAvatar() {
    const c = ctx();
    const ch = c.characters?.[c.characterId];
    return ch?.avatar || '';
}

/** Same idea as SillyTavern's "Filter to / Exclude characters" on an entry. */
function passesCharFilter(e) {
    const f = e.characterFilter;
    if (!f || (!f.names?.length && !f.tags?.length)) return true;
    const avatar = currentAvatar();
    const file = avatar.replace(/\.[^.]+$/, '');
    if (f.names?.length) {
        const included = f.names.includes(file);
        if (f.isExclude ? included : !included) return false;
    }
    if (f.tags?.length) {
        const charTags = ctx().tagMap?.[avatar] || [];
        const included = f.tags.some(t => charTags.includes(t));
        if (f.isExclude ? included : !included) return false;
    }
    return true;
}

function passesTrigger(e) {
    if (!e.triggers?.length || !genInfo) return true;
    return e.triggers.includes(genInfo.type || 'normal');
}

function recentQueryText() {
    const n = Math.max(1, Number(getSettings().queryMessages) || 4);
    const msgs = (ctx().chat || []).filter(m => !m.is_system && m.mes).slice(-n);
    return msgs.map(m => m.mes).join('\n');
}

/** How recently each entry was sent (1 = last reply, halving each reply before) and the topics in play. */
function continuityState() {
    const st = chatState();
    const turns = Math.max(0, Number(getSettings().continuityTurns) || 0);
    const cont = new Map();
    const topics = new Set();
    if (!st || !turns) return { cont, topics };
    const recent = st.history.slice(-turns).reverse();
    recent.forEach((h, age) => {
        for (const k of h.picks || []) cont.set(k, Math.max(cont.get(k) || 0, Math.pow(0.5, age)));
        for (const t of h.topics || []) topics.add(Smart.normText(t).trim());
    });
    return { cont, topics };
}

function entryTopic(e) {
    return e.starkitLore?.topic || (String(e.group || '').split(/,\s*/)[0] || '').trim();
}

function toDoc(e, cont) {
    const plain = [];
    const regexes = [];
    for (const k of Array.isArray(e.key) ? e.key : []) {
        const re = Smart.keyRegex(k);
        if (re) regexes.push(re);
        else if (String(k).trim()) plain.push(String(k).trim());
    }
    const tag = e.starkitLore || {};
    const names = [];
    const subject = [...plain, ...(tag.aliases || [])];
    if (subject.length) names.push(subject);
    const secondary = (Array.isArray(e.keysecondary) ? e.keysecondary : []).filter(k => !Smart.keyRegex(k));
    return {
        id: entryKey(e),
        text: `${e.comment || ''} ${e.content || ''} ${secondary.join(' ')} ${(tag.keywords || []).join(' ')}`,
        names,
        regexes,
        importance: tag.importance,
        topic: entryTopic(e),
        continuity: cont.get(entryKey(e)) || 0,
    };
}

/** Pick which candidates are sent, best first, within the limits. */
function choose(candidates, query) {
    const s = getSettings();
    const c = ctx();
    const { cont, topics } = continuityState();
    const byKey = new Map(candidates.map(x => [entryKey(x.e), x]));
    const ranked = Smart.rankEntries({
        docs: candidates.map(x => toDoc(x.e, cont)),
        query,
        activeTopics: topics,
        weights: { ...DEFAULT_WEIGHTS, ...s.weights },
        ownerNames: [c.name1, c.name2],
    });
    const topK = Math.max(0, Number(s.topK) || 0);
    const perBook = Math.max(0, Number(s.maxPerBook) || 0);
    const maxWords = Math.max(0, Number(s.maxWords) || 0);
    const minRel = Math.max(0, Number(s.minRelevance) || 0);
    const countBook = new Map();
    let words = 0;
    const picked = [];
    const take = (r, force = false) => {
        const x = byKey.get(r.id);
        const book = x.e.world;
        const w = wordCount(x.e.content);
        if (!force) {
            if (picked.filter(p => !p.forced).length >= topK) return false;
            if (perBook && (countBook.get(book) || 0) >= perBook) return false;
            if (maxWords && words + w > maxWords && picked.length) return false;
        }
        countBook.set(book, (countBook.get(book) || 0) + 1);
        words += w;
        picked.push({ ...r, x, forced: force });
        return true;
    };
    const evidence = (r) => r.named || r.parts.relevance >= minRel;
    if (s.keywordAlways) for (const r of ranked) if (r.named) take(r, true);
    for (const r of ranked) {
        if (picked.some(p => p.id === r.id) || !evidence(r)) continue;
        take(r);
    }
    return { picked, ranked, byKey };
}

/**
 * SillyTavern is about to scan its lorebooks: take the Smart entries out,
 * add the books attached here, and put back the Smart picks as always-on.
 */
async function onEntriesLoaded(lore) {
    const s = getSettings();
    if (!s.enabled || !hasChat() || !lore) return;
    try {
        const candidates = [];
        const seen = new Set();
        const sources = {};
        for (const src of ['chat', 'persona', 'character', 'global']) {
            const arr = lore[POOL_OF[src]];
            if (!Array.isArray(arr)) continue;
            sources[src] = [...new Set(arr.map(e => e.world).filter(Boolean))];
            for (const w of sources[src]) seen.add(w);
            if (!s.smartSources[src]) continue;
            for (let i = arr.length - 1; i >= 0; i--) {
                if (!isSmartCandidate(arr[i])) continue;
                candidates.push({ e: arr[i], home: arr, src });
                arr.splice(i, 1);
            }
        }

        // Books attached here go in with the chat lorebook's entries (they are this chat's books).
        const home = Array.isArray(lore.chatLore) ? lore.chatLore : null;
        sources.attached = [];
        if (home) {
            for (const b of activeAttachedBooks()) {
                if (seen.has(b.name)) continue;
                seen.add(b.name);
                const data = await ctx().loadWorldInfo(b.name);
                if (!data?.entries) continue;
                sources.attached.push(b.name);
                const smart = s.smartSources.attached && bookMode(b.name) === MODE.SMART;
                for (const raw of Object.values(data.entries)) {
                    const { uid, ...rest } = raw;
                    const e = structuredClone({ uid, world: b.name, ...rest });
                    if (smart && isSmartCandidate(e)) candidates.push({ e, home, src: 'attached' });
                    else home.push(e);
                }
            }
        }

        const eligible = candidates.filter(x => passesCharFilter(x.e) && passesTrigger(x.e));
        const query = recentQueryText();
        const { picked, ranked, byKey } = eligible.length ? choose(eligible, query) : { picked: [], ranked: [], byKey: new Map() };
        for (const p of picked) p.x.home.push({ ...p.x.e, constant: true });

        lastScan = {
            at: Date.now(),
            chat: chatId(),
            sources,
            candidates: eligible.length,
            picked: picked.map(p => ({ id: p.id, score: p.score, parts: p.parts, named: p.named, forced: p.forced, entry: p.x.e })),
            ranked: ranked.slice(0, 30).map(r => ({ id: r.id, score: r.score, parts: r.parts, named: r.named, entry: byKey.get(r.id)?.e })),
            dry: !genInfo || !!genInfo.dryRun,
        };
        if (genInfo && !genInfo.dryRun && genInfo.type !== 'quiet') {
            pendingPicks = {
                picks: picked.map(p => p.id),
                topics: [...new Set(picked.map(p => entryTopic(p.x.e)).filter(Boolean))],
            };
        }
        if (picked.length) log(`Smart recall: sent ${picked.length} of ${eligible.length}:`, picked.map(p => `${p.id} ${p.score.toFixed(2)}`).join(', '));
        renderStBooks();
    } catch (e) {
        console.error(LOG, 'Smart recall failed; SillyTavern scans as usual for this reply.', e);
    }
}

/** A reply arrived: what it was sent now counts as "in play" for the next replies. */
async function onMessageReceived(mesId) {
    if (!pendingPicks) return;
    const st = chatState(true);
    if (!st) return;
    const mes = Number.isInteger(Number(mesId)) ? Number(mesId) : (ctx().chat?.length || 1) - 1;
    // A swipe or regenerate replaces that reply's record instead of adding one.
    st.history = st.history.filter(h => h.mes !== mes && h.mes < mes);
    st.history.push({ mes, ...pendingPicks });
    st.history = st.history.slice(-TUNING.historyKeep);
    pendingPicks = null;
    ctx().saveMetadataDebounced?.();
}

/** Run a dry World Info scan to see what Smart recall would pick right now. */
async function dryScan() {
    const c = ctx();
    if (!hasChat() || typeof c.getWorldInfoPrompt !== 'function') return null;
    const chat = (c.chat || []).filter(m => !m.is_system).map(m => `${m.name}: ${m.mes}`).reverse();
    const max = Number(c.maxContext) || 8192;
    const before = lastScan;
    const result = await c.getWorldInfoPrompt(chat, max, true, { trigger: 'normal' });
    return { result, scan: lastScan !== before ? lastScan : null };
}

let quietTimer = null;
function scheduleQuietScan() {
    clearTimeout(quietTimer);
    quietTimer = setTimeout(async () => {
        if ((genInfo && !genInfo.dryRun) || !hasChat() || !getSettings().enabled) return;
        try { await dryScan(); } catch { /* panel just shows less */ }
    }, 1200);
}

// ─── Smart tags ──────────────────────────────────────────────────────
//
// A model reads each entry once and writes its importance, topic, other
// names and search words, the same extra data Memory Clusters' memory model
// writes for each memory. They are kept on the entry as `starkitLore`, so
// they travel with the lorebook. An entry you change later is tagged again.

let tagging = null;   // { stop: boolean }

function tagHash(e) {
    return hashText(`${e.comment || ''}\n${(e.key || []).join(',')}\n${e.content || ''}`);
}

function needsTags(e) {
    return !e.memClusters && hasContent(e) && e.starkitLore?.hash !== tagHash(e);
}

function parseJsonArray(text) {
    const t = String(text || '').replace(/```(?:json)?/gi, '');
    const a = t.indexOf('[');
    const b = t.lastIndexOf(']');
    if (a === -1 || b <= a) throw new Error('the reply had no JSON list');
    const list = JSON.parse(t.slice(a, b + 1));
    if (!Array.isArray(list)) throw new Error('the reply was not a JSON list');
    return list;
}

function cleanList(v, max) {
    const arr = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [];
    return [...new Set(arr.map(x => String(x || '').trim()).filter(Boolean))].slice(0, max);
}

async function tagBooks(names) {
    if (tagging) { notify('warning', 'Smart tags are already being written.'); return; }
    const s = getSettings();
    tagging = { stop: false };
    let done = 0;
    let failed = 0;
    try {
        for (const name of names) {
            const data = await ctx().loadWorldInfo(name);
            if (!data?.entries) continue;
            const todo = Object.values(data.entries).filter(needsTags);
            if (!todo.length) continue;
            const topics = new Set(Object.values(data.entries).map(e => e.starkitLore?.topic).filter(Boolean));
            const size = Math.max(1, Number(s.tagChunk) || 10);
            for (let i = 0; i < todo.length; i += size) {
                if (tagging.stop) throw new Error('stopped');
                const chunk = todo.slice(i, i + size);
                setTagStatus(`Writing smart tags for "${name}": ${Math.min(i + size, todo.length)} of ${todo.length} entries…`);
                const entriesText = chunk.map(e => [
                    `<entry id="${e.uid}">`,
                    e.comment ? `Title: ${e.comment}` : '',
                    e.key?.length ? `Keys: ${e.key.join(', ')}` : '',
                    String(e.content).slice(0, TUNING.tagContentMax),
                    '</entry>',
                ].filter(Boolean).join('\n')).join('\n\n');
                const prompt = fill(s.tagPrompt || DEFAULT_TAG_PROMPT, { entries: entriesText, topics: [...topics].join('\n') || '(none yet)', book: name });
                let list;
                try {
                    const reply = await withTimeout(sendSummarizerRequest(s, s.tagSystemPrompt || DEFAULT_TAG_SYSTEM_PROMPT, prompt), TUNING.tagTimeout, 'The smart-tag request');
                    list = parseJsonArray(reply);
                } catch (e) {
                    if (tagging.stop) throw new Error('stopped');
                    console.warn(LOG, `Smart tags for "${name}" failed for one group of entries:`, e);
                    failed += chunk.length;
                    continue;
                }
                const found = new Map(list.map(x => [String(x?.id ?? x?.uid ?? ''), x]));
                // Read the book again right before saving, so edits made meanwhile aren't lost.
                const fresh = await ctx().loadWorldInfo(name);
                let changed = 0;
                for (const e of chunk) {
                    const t = found.get(String(e.uid));
                    const target = fresh?.entries?.[e.uid];
                    if (!t || !target) { failed++; continue; }
                    const importance = Math.round(Number(t.importance));
                    target.starkitLore = {
                        importance: importance >= 1 && importance <= 10 ? importance : 5,
                        topic: String(t.topic || '').trim().slice(0, 60),
                        aliases: cleanList(t.aliases, 6),
                        keywords: cleanList(t.keywords, 8),
                        hash: tagHash(target),
                    };
                    if (target.starkitLore.topic) topics.add(target.starkitLore.topic);
                    changed++;
                }
                if (changed) {
                    await ctx().saveWorldInfo(name, fresh, true);
                    try { ctx().reloadWorldInfoEditor?.(name); } catch { /* editor not open */ }
                    done += changed;
                }
            }
        }
        const msg = done || failed
            ? `Smart tags written for ${done} ${done === 1 ? 'entry' : 'entries'}${failed ? `; ${failed} could not be tagged (see the browser console)` : ''}.`
            : 'Every entry already has up-to-date smart tags.';
        notify(failed ? 'warning' : 'success', msg);
        setTagStatus(msg);
    } catch (e) {
        const msg = e?.message === 'stopped' ? `Stopped. Smart tags written for ${done} ${done === 1 ? 'entry' : 'entries'}.` : `Smart tags failed: ${e?.message || e}`;
        notify(e?.message === 'stopped' ? 'info' : 'error', msg);
        setTagStatus(msg);
    } finally {
        tagging = null;
        renderAll();
    }
}

async function countUntagged(names) {
    let total = 0;
    let need = 0;
    for (const name of names) {
        const data = await ctx().loadWorldInfo(name);
        for (const e of Object.values(data?.entries || {})) {
            if (e.memClusters || !hasContent(e)) continue;
            total++;
            if (needsTags(e)) need++;
        }
    }
    return { total, need };
}

function setTagStatus(t) {
    $('#slb_tag_status').text(t || '');
}

// ─── Panel ───────────────────────────────────────────────────────────

function bookOptions(exclude = new Set()) {
    const s = getSettings();
    const books = allBooks().filter(b => !exclude.has(b));
    const inFolder = new Set();
    let html = '<option value="">Choose a lorebook…</option>';
    for (const f of s.folders) {
        const list = f.books.filter(b => books.includes(b));
        list.forEach(b => inFolder.add(b));
        if (list.length) html += `<optgroup label="📁 ${esc(f.name)}">${list.map(b => `<option value="${esc(b)}">${esc(b)}</option>`).join('')}</optgroup>`;
    }
    const rest = books.filter(b => !inFolder.has(b));
    if (rest.length) html += `<optgroup label="Not in a folder">${rest.map(b => `<option value="${esc(b)}">${esc(b)}</option>`).join('')}</optgroup>`;
    return html;
}

function modeButton(name) {
    const smart = bookMode(name) === MODE.SMART;
    return `<button class="menu_button slb-mode ${smart ? 'slb-mode-smart' : ''}" data-act="mode" data-book="${esc(name)}"
        title="${smart ? 'Smart: entries are scored against the recent messages and the best ones are sent. Click for Keyword.' : 'Keyword: SillyTavern turns entries on by their keywords, as usual. Click for Smart.'} This is the same in every chat.">${smart ? '<i class="fa-solid fa-wand-magic-sparkles"></i> Smart' : '<i class="fa-solid fa-key"></i> Keyword'}</button>`;
}

function bookRow(b) {
    const missing = !bookExists(b.name);
    return `<div class="slb-book ${b.muted ? 'slb-muted' : ''}" data-book="${esc(b.name)}">
        ${b.direct ? '' : `<input type="checkbox" class="slb-mute" data-act="mute" data-book="${esc(b.name)}" ${b.muted ? '' : 'checked'} title="Use this book in this chat">`}
        <span class="slb-book-name">${esc(b.name)}${missing ? ' <small class="slb-warn">(not found)</small>' : ''}</span>
        ${missing ? '' : modeButton(b.name)}
        ${missing ? '' : `<button class="menu_button slb-icon" data-act="open" data-book="${esc(b.name)}" title="Open in the World Info editor"><i class="fa-solid fa-book-open"></i></button>`}
        ${b.direct ? `<button class="menu_button slb-icon slb-danger" data-act="detach" data-book="${esc(b.name)}" title="Take this book off this chat"><i class="fa-solid fa-xmark"></i></button>` : ''}
    </div>`;
}

function renderChat() {
    const box = $('#slb_chat');
    if (!box.length) return;
    const st = chatState();
    if (!hasChat()) {
        box.html('<small>Open a chat to attach lorebooks to it.</small>');
        $('#slb_attach_row').hide();
        return;
    }
    $('#slb_attach_row').show();
    const list = attachedBooks(st);
    const s = getSettings();
    const attachedFolders = new Set(st?.folders || []);
    let html = '';
    if (!list.length && !attachedFolders.size) html = '<small>No lorebooks attached to this chat yet. Pick one below, or attach a whole folder.</small>';

    // Grouped by folder, in your folder order; then books not in a folder.
    const groups = [...s.folders.map(f => ({ id: f.id, name: f.name })), { id: null, name: 'Not in a folder' }];
    for (const g of groups) {
        const books = list.filter(b => (b.folderId || null) === g.id);
        const whole = g.id && attachedFolders.has(g.id);
        if (!books.length && !whole) continue;
        html += `<div class="slb-group">
            <div class="slb-group-head">
                <i class="fa-solid ${g.id ? 'fa-folder-open' : 'fa-book'}"></i>
                <span class="slb-group-name">${esc(g.name)}</span>
                ${whole ? '<small class="slb-chip" title="The whole folder is attached: books you add to it later come along too.">whole folder</small>' : ''}
                ${whole ? `<button class="menu_button slb-icon slb-danger" data-act="detach-folder" data-folder="${esc(g.id)}" title="Take this folder off this chat"><i class="fa-solid fa-xmark"></i></button>` : ''}
            </div>
            ${books.map(bookRow).join('') || '<small class="slb-empty">This folder is empty.</small>'}
        </div>`;
    }
    for (const fid of attachedFolders) {
        if (!folderById(fid)) html += `<div class="slb-group"><small class="slb-warn">A folder attached here was deleted.</small> <button class="menu_button" data-act="detach-folder" data-folder="${esc(fid)}">Remove</button></div>`;
    }
    box.html(html);

    const direct = new Set(st?.books || []);
    $('#slb_attach_book').html(bookOptions(direct));
    $('#slb_attach_folder').html('<option value="">Choose a folder…</option>' + s.folders
        .filter(f => !attachedFolders.has(f.id))
        .map(f => `<option value="${esc(f.id)}">📁 ${esc(f.name)} (${f.books.length})</option>`).join(''));
}

function renderStBooks() {
    const box = $('#slb_st_books');
    if (!box.length) return;
    if (!hasChat()) { box.html(''); return; }
    const s = getSettings();
    const src = lastScan?.chat === chatId() ? lastScan.sources : null;
    if (!src) { box.html('<small>Shown after the next reply, or press Preview recall.</small>'); return; }
    let html = '';
    for (const key of ['chat', 'character', 'global', 'persona']) {
        for (const name of src[key] || []) {
            const on = s.smartSources[key];
            html += `<div class="slb-book" data-book="${esc(name)}">
                <span class="slb-book-name">${esc(name)} <small class="slb-chip">${esc(SOURCE_LABEL[key])}</small></span>
                ${on ? modeButton(name) : '<small class="slb-chip" title="Smart recall is off for this kind of lorebook (Smart recall settings).">SillyTavern keywords</small>'}
                <button class="menu_button slb-icon" data-act="open" data-book="${esc(name)}" title="Open in the World Info editor"><i class="fa-solid fa-book-open"></i></button>
            </div>`;
        }
    }
    box.html(html || '<small>None right now.</small>');
}

function renderFolders() {
    const box = $('#slb_folders');
    if (!box.length) return;
    const s = getSettings();
    const filter = Smart.normText($('#slb_folder_filter').val() || '').trim();
    const books = allBooks();
    const match = (b) => !filter || Smart.normText(b).includes(filter);
    const open = new Set(box.find('details.slb-folder[open]').map((_, el) => $(el).data('folder')).get());
    const moveSelect = (book, current) => `<select class="text_pole slb-move" data-act="move" data-book="${esc(book)}" title="Move to folder">
        <option value="" ${current ? '' : 'selected'}>Not in a folder</option>
        ${s.folders.map(f => `<option value="${esc(f.id)}" ${f.id === current ? 'selected' : ''}>📁 ${esc(f.name)}</option>`).join('')}
    </select>`;
    const row = (b, fid) => `<div class="slb-book" data-book="${esc(b)}">
        <span class="slb-book-name">${esc(b)}${books.includes(b) ? '' : ' <small class="slb-warn">(not found)</small>'}</span>
        ${moveSelect(b, fid)}
    </div>`;

    let html = '';
    s.folders.forEach((f, i) => {
        const list = f.books.filter(match);
        if (filter && !list.length && !Smart.normText(f.name).includes(filter)) return;
        html += `<details class="slb-folder" data-folder="${esc(f.id)}" ${open.has(f.id) || filter ? 'open' : ''}>
            <summary>
                <i class="fa-solid fa-folder"></i>
                <span class="slb-group-name">${esc(f.name)}</span>
                <small class="slb-count">${f.books.length}</small>
                <span class="slb-folder-tools">
                    <button class="menu_button slb-icon" data-act="folder-attach" data-folder="${esc(f.id)}" title="Attach this whole folder to this chat"><i class="fa-solid fa-link"></i></button>
                    <button class="menu_button slb-icon" data-act="folder-up" data-folder="${esc(f.id)}" title="Move up" ${i === 0 ? 'disabled' : ''}><i class="fa-solid fa-arrow-up"></i></button>
                    <button class="menu_button slb-icon" data-act="folder-down" data-folder="${esc(f.id)}" title="Move down" ${i === s.folders.length - 1 ? 'disabled' : ''}><i class="fa-solid fa-arrow-down"></i></button>
                    <button class="menu_button slb-icon" data-act="folder-rename" data-folder="${esc(f.id)}" title="Rename"><i class="fa-solid fa-pen"></i></button>
                    <button class="menu_button slb-icon slb-danger" data-act="folder-delete" data-folder="${esc(f.id)}" title="Delete this folder (the lorebooks in it are kept)"><i class="fa-solid fa-trash"></i></button>
                </span>
            </summary>
            <div class="slb-folder-body">
                ${list.map(b => row(b, f.id)).join('') || '<small class="slb-empty">No lorebooks in this folder yet.</small>'}
                <div class="slb-add-row">
                    <select class="text_pole" data-act="folder-add-select" data-folder="${esc(f.id)}">${bookOptions(new Set(f.books))}</select>
                    <button class="menu_button" data-act="folder-add" data-folder="${esc(f.id)}"><i class="fa-solid fa-plus"></i> Add</button>
                </div>
            </div>
        </details>`;
    });
    const inFolder = new Set(s.folders.flatMap(f => f.books));
    const loose = books.filter(b => !inFolder.has(b) && match(b));
    html += `<details class="slb-folder slb-unsorted" data-folder="__unsorted" ${open.has('__unsorted') || filter ? 'open' : ''}>
        <summary><i class="fa-regular fa-folder"></i> <span class="slb-group-name">Not in a folder</span> <small class="slb-count">${books.filter(b => !inFolder.has(b)).length}</small></summary>
        <div class="slb-folder-body">${loose.map(b => row(b, '')).join('') || '<small class="slb-empty">Every lorebook is in a folder.</small>'}</div>
    </details>`;
    box.html(html);
}

function renderStatus() {
    const box = $('#slb_status');
    if (!box.length) return;
    const s = getSettings();
    if (!eventsOk) { box.html('<span class="slb-warn">Your SillyTavern is too old for Smart recall and attached lorebooks. Please update SillyTavern.</span>'); return; }
    if (!s.enabled) { box.text('Off.'); return; }
    if (!hasChat()) { box.text('No chat open.'); return; }
    const n = activeAttachedBooks().length;
    let t = `${n} ${n === 1 ? 'lorebook' : 'lorebooks'} attached to this chat.`;
    if (lastScan?.chat === chatId()) {
        t += ` Smart recall ${lastScan.dry ? 'would send' : 'sent'} ${lastScan.picked.length} of ${lastScan.candidates} ${lastScan.candidates === 1 ? 'entry' : 'entries'}${lastScan.dry ? ' right now' : ' last reply'}.`;
    }
    box.text(t);
}

function renderAll() {
    renderStatus();
    renderChat();
    renderStBooks();
    renderFolders();
}

function loadSettingsIntoUI() {
    const s = getSettings();
    $('#slb_settings [data-setting]').each((_, el) => {
        const path = el.dataset.setting;
        const v = getPath(s, path);
        if (el.type === 'checkbox') el.checked = !!v;
        else el.value = v ?? '';
    });
    $('#slb_profile_row').toggle(s.connectionSource === SOURCE.PROFILE);
    const sel = document.getElementById('slb_profile');
    if (sel) populateProfileDropdown(sel, s.connectionProfileId);
}

async function previewRecall() {
    if (!hasChat()) { notify('info', 'Open a chat first.'); return; }
    let scan;
    try {
        ({ scan } = await dryScan() || {});
    } catch (e) {
        notify('error', `Preview failed: ${e?.message || e}`);
        return;
    }
    renderAll();
    if (!scan || !scan.candidates) { notify('info', 'Nothing to preview: no Smart lorebooks with entries are connected to this chat.'); return; }
    const pct = (v) => `${Math.round(v * 100)}`;
    const pickedIds = new Set(scan.picked.map(p => p.id));
    const row = (r) => {
        const e = r.entry || {};
        const title = e.comment || (e.key || []).slice(0, 3).join(', ') || `Entry ${e.uid}`;
        const p = r.parts;
        return `<tr class="${pickedIds.has(r.id) ? 'slb-picked' : ''}">
            <td>${pickedIds.has(r.id) ? '✔' : ''}</td>
            <td><b>${esc(title)}</b><br><small>${esc(e.world)}${e.starkitLore ? ' · tagged' : ''}</small></td>
            <td>${r.score.toFixed(2)}</td>
            <td><small>words ${pct(p.relevance)} · names ${pct(p.names)} · topic ${pct(p.topic)} · importance ${pct(p.importance)} · in play ${pct(p.continuity)}</small></td>
        </tr>`;
    };
    const shown = [...scan.picked, ...scan.ranked.filter(r => !pickedIds.has(r.id))].slice(0, 30);
    const html = `<div class="slb-preview">
        <h3>Smart recall right now</h3>
        <p>${scan.picked.length} of ${scan.candidates} ${scan.candidates === 1 ? 'entry' : 'entries'} would be sent. The ticked rows are sent; the rest are the next best, so you can see how close they came. Always-on and Keyword entries are left to SillyTavern and aren't listed.</p>
        <table class="slb-preview-table"><thead><tr><th></th><th>Entry</th><th>Score</th><th>Why</th></tr></thead>
        <tbody>${shown.map(row).join('') || '<tr><td colspan="4">No entries match the recent messages.</td></tr>'}</tbody></table>
    </div>`;
    const c = ctx();
    await c.callGenericPopup(html, c.POPUP_TYPE?.TEXT ?? 1, '', { wide: true, large: true, allowVerticalScrolling: true });
}

async function askText(title, value = '') {
    const c = ctx();
    const r = await c.callGenericPopup(title, c.POPUP_TYPE?.INPUT ?? 3, value);
    return typeof r === 'string' ? r.trim() : '';
}

async function confirmBox(text) {
    const c = ctx();
    const r = await c.callGenericPopup(text, c.POPUP_TYPE?.CONFIRM ?? 2);
    return r === (c.POPUP_RESULT?.AFFIRMATIVE ?? 1) || r === true;
}

function bindUI() {
    const root = $('#slb_settings');

    root.on('change input', '[data-setting]', (ev) => {
        const el = ev.currentTarget;
        if (ev.type === 'input' && (el.type === 'checkbox' || el.tagName === 'SELECT')) return;
        const s = getSettings();
        let v = el.type === 'checkbox' ? el.checked : el.value;
        if (el.type === 'number' || el.type === 'range') v = Number(v);
        setPath(s, el.dataset.setting, v);
        saveSettings();
        if (el.dataset.setting === 'connectionSource') $('#slb_profile_row').toggle(v === SOURCE.PROFILE);
        if (el.dataset.setting === 'defaultMode' || el.dataset.setting.startsWith('smartSources') || el.dataset.setting === 'enabled') renderAll();
    });

    root.on('change', '#slb_profile', (ev) => {
        getSettings().connectionProfileId = ev.currentTarget.value;
        saveSettings();
    });

    root.on('click', '#slb_attach_book_btn', async () => {
        const name = $('#slb_attach_book').val();
        if (!name) return;
        await attachBook(name);
        renderAll();
        scheduleQuietScan();
    });
    root.on('click', '#slb_attach_folder_btn', async () => {
        const id = $('#slb_attach_folder').val();
        if (!id) return;
        await attachFolder(id);
        renderAll();
        scheduleQuietScan();
    });

    root.on('click', '[data-act]', async (ev) => {
        const el = ev.currentTarget;
        const act = el.dataset.act;
        if (el.tagName === 'SELECT' || el.type === 'checkbox') return;
        if (el.closest('summary')) ev.preventDefault();
        const book = el.dataset.book;
        const fid = el.dataset.folder;
        const s = getSettings();
        switch (act) {
            case 'mode': {
                s.bookModes[book] = bookMode(book) === MODE.SMART ? MODE.KEYWORD : MODE.SMART;
                saveSettings();
                renderChat();
                renderStBooks();
                scheduleQuietScan();
                break;
            }
            case 'open':
                if (!openInEditor(book)) notify('warning', `"${book}" was not found.`);
                break;
            case 'detach':
                await detachBook(book);
                renderAll();
                break;
            case 'detach-folder':
                await detachFolder(fid);
                renderAll();
                break;
            case 'folder-attach':
                if (!hasChat()) { notify('info', 'Open a chat first.'); break; }
                await attachFolder(fid);
                notify('success', `Attached the folder "${folderById(fid)?.name}" to this chat.`, { timeOut: 2000 });
                renderAll();
                break;
            case 'folder-up':
            case 'folder-down': {
                const i = s.folders.findIndex(f => f.id === fid);
                const j = act === 'folder-up' ? i - 1 : i + 1;
                if (i < 0 || j < 0 || j >= s.folders.length) break;
                [s.folders[i], s.folders[j]] = [s.folders[j], s.folders[i]];
                saveSettings();
                renderAll();
                break;
            }
            case 'folder-rename': {
                const f = folderById(fid);
                const name = await askText('New name for this folder:', f?.name || '');
                if (!f || !name) break;
                f.name = name;
                saveSettings();
                renderAll();
                break;
            }
            case 'folder-delete': {
                const f = folderById(fid);
                if (!f || !(await confirmBox(`Delete the folder "${esc(f.name)}"? The lorebooks in it are kept; they just won't be in a folder anymore. Chats that had this folder attached lose those books.`))) break;
                s.folders = s.folders.filter(x => x.id !== fid);
                saveSettings();
                renderAll();
                break;
            }
            case 'folder-add': {
                const name = root.find(`select[data-act="folder-add-select"][data-folder="${fid}"]`).val();
                if (!name) break;
                moveBookToFolder(name, fid);
                renderAll();
                break;
            }
        }
    });

    root.on('change', 'input[data-act="mute"]', async (ev) => {
        await setMuted(ev.currentTarget.dataset.book, !ev.currentTarget.checked);
        renderAll();
    });

    root.on('change', 'select[data-act="move"]', (ev) => {
        moveBookToFolder(ev.currentTarget.dataset.book, ev.currentTarget.value);
        renderAll();
    });

    root.on('click', '#slb_new_folder_btn', () => {
        const name = String($('#slb_new_folder').val() || '').trim();
        if (!name) { notify('info', 'Type a name for the folder first.'); return; }
        getSettings().folders.push({ id: newId(), name, books: [] });
        $('#slb_new_folder').val('');
        saveSettings();
        renderAll();
    });
    root.on('keydown', '#slb_new_folder', (ev) => { if (ev.key === 'Enter') $('#slb_new_folder_btn').trigger('click'); });
    root.on('input', '#slb_folder_filter', () => renderFolders());

    root.on('click', '#slb_preview', previewRecall);
    root.on('click', '#slb_refresh', () => { renderAll(); scheduleQuietScan(); });

    root.on('click', '#slb_reset_weights', () => {
        getSettings().weights = { ...DEFAULT_WEIGHTS };
        saveSettings();
        loadSettingsIntoUI();
    });
    root.on('click', '#slb_reset_tag_prompt', () => {
        const s = getSettings();
        s.tagPrompt = DEFAULT_TAG_PROMPT;
        s.tagSystemPrompt = DEFAULT_TAG_SYSTEM_PROMPT;
        saveSettings();
        loadSettingsIntoUI();
    });

    root.on('click', '#slb_tag_chat', async () => {
        if (!hasChat()) { notify('info', 'Open a chat first.'); return; }
        const names = new Set(activeAttachedBooks().map(b => b.name));
        for (const key of ['chat', 'character', 'global', 'persona']) for (const n of lastScan?.sources?.[key] || []) names.add(n);
        const smartNames = [...names].filter(n => bookExists(n) && bookMode(n) === MODE.SMART);
        if (!smartNames.length) { notify('info', 'This chat has no Smart lorebooks to tag.'); return; }
        const { total, need } = await countUntagged(smartNames);
        if (!need) { notify('info', `All ${total} entries already have up-to-date smart tags.`); return; }
        const size = Math.max(1, Number(getSettings().tagChunk) || 10);
        const ok = await confirmBox(`Write smart tags for ${need} of ${total} entries in ${smartNames.length} ${smartNames.length === 1 ? 'lorebook' : 'lorebooks'}?<br><br>That is about ${Math.ceil(need / size)} requests to the tag model, and each entry is sent once. The tags are saved in the lorebooks.`);
        if (ok) tagBooks(smartNames);
    });
    root.on('click', '#slb_tag_stop', () => { if (tagging) tagging.stop = true; });

    // Lists can change while the panel is closed (books made or deleted elsewhere).
    root.on('click', '.inline-drawer-toggle', () => setTimeout(renderAll, 50));
}

function addWandButton() {
    const menu = $('#extensionsMenu');
    if (!menu.length || $('#slb_wand').length) return;
    menu.append(`<div id="slb_wand" class="list-group-item flex-container flexGap5" title="Lorebooks attached to this chat">
        <div class="fa-solid fa-book-atlas extensionsMenuExtensionButton"></div>
        <span>Chat lorebooks</span>
    </div>`);
    $('#slb_wand').on('click', () => {
        const toggle = $('#extensions-settings-button .drawer-toggle');
        if (!$('#rm_extensions_block').hasClass('openDrawer')) toggle.trigger('click');
        const drawer = $('#slb_settings > .inline-drawer');
        if (!drawer.find('> .inline-drawer-content').is(':visible')) drawer.find('> .inline-drawer-toggle').trigger('click');
        $('#slb_section_chat').attr('open', '');
        setTimeout(() => document.getElementById('slb_settings')?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 200);
    });
}

// ─── Testing branch tag ──────────────────────────────────────────────
/*
 * New things land on the "testing" branch first. When this copy was installed from
 * that branch (by hand, or with the Starkit Hangar's alien switch), the settings
 * header says so. On main nothing is shown, so this code can be merged as it is.
 */
function extensionFolder() {
    try {
        const parts = new URL(import.meta.url).pathname.split('/');
        return decodeURIComponent(parts[parts.length - 2] || '');
    } catch { return ''; }
}

async function installedBranch() {
    const folder = extensionFolder();
    if (!folder) return '';
    const headers = SillyTavern.getContext().getRequestHeaders();
    for (const global of [false, true]) {
        try {
            const r = await fetch('/api/extensions/version', { method: 'POST', headers, body: JSON.stringify({ extensionName: folder, global }) });
            if (!r.ok) continue;
            const data = await r.json();
            return String(data?.currentBranchName || '');
        } catch { /* try the other place */ }
    }
    return '';
}

async function showBranchTag() {
    const branch = await installedBranch();
    if (!/(^|\/)testing$/.test(branch)) return;
    const title = $('#slb_settings > .inline-drawer > .inline-drawer-header > b').first();
    if (!title.length || title.next('.slb-branch-tag').length) return;
    title.after('<span class="slb-branch-tag" title="Installed from the testing branch. New things land here first, so it can break and updates often. Install from main for the stable version.">Testing</span>');
}

// ─── Starkit look ────────────────────────────────────────────────────
/*
 * Three looks, shared by every Starkit extension: Space Age (the default), Cosmic Arcade,
 * and Classic, which follows your SillyTavern theme and is how this panel always looked.
 * Starkit Lorebooks draws only its settings panel, so it has one choice of its own:
 *   panelStyle  its settings panel
 * It is saved in extensionSettings.starkit.ships.slb. The Starkit Hangar's choice is saved
 * at the top of extensionSettings.starkit and sets every Starkit extension at once: it clears
 * each extension's own choice, and a choice left unset here follows the Hangar.
 * Cosmic Arcade is built on Space Age: both put the Space Age class on <body>, and Arcade
 * adds its own class, which recolours and reshapes the Space Age rules.
 * Every copy of the controls listens for "starkit:look" to stay in step.
 */
const STARKIT_ID = 'slb';
const STARKIT_LOOKS = [
    { key: 'panelStyle', cls: 'slb-space-age-panels', arcade: 'slb-arcade-panels', label: 'Settings panel', hint: 'These settings and the recall preview' },
];
const STARKIT_THEMES = [
    { value: 'space-age', name: 'Space Age', note: "Retro '72 sunset stripes" },
    { value: 'arcade', name: 'Cosmic Arcade', note: 'Neon, pixel type and scanlines' },
    { value: 'classic', name: 'Classic', note: 'Follows your SillyTavern theme' },
];

function normalizeStarkitLook(value) {
    return value === 'classic' || value === 'arcade' ? value : 'space-age';
}

function getStarkitLook(key) {
    const all = SillyTavern.getContext().extensionSettings?.starkit ?? {};
    const own = all.ships?.[STARKIT_ID] ?? {};
    // Before there were two switches, "style" set both; the panels follow it until set on their own.
    const value = own[key] ?? (key === 'panelStyle' ? (all.panelStyle ?? all.style) : all.style);
    return normalizeStarkitLook(value);
}

function applyStarkitStyle() {
    try {
        for (const look of STARKIT_LOOKS) {
            const value = getStarkitLook(look.key);
            document.body.classList.toggle(look.cls, value !== 'classic');
            document.body.classList.toggle(look.arcade, value === 'arcade');
        }
    } catch { /* keep the current look */ }
}

// The Hangar, or this extension's own controls, changed a look.
document.addEventListener('starkit:look', applyStarkitStyle);

function setStarkitLook(key, value) {
    const c = SillyTavern.getContext();
    const isObject = v => v && typeof v === 'object';
    if (!isObject(c.extensionSettings.starkit)) c.extensionSettings.starkit = {};
    const all = c.extensionSettings.starkit;
    if (!isObject(all.ships)) all.ships = {};
    if (!isObject(all.ships[STARKIT_ID])) all.ships[STARKIT_ID] = {};
    all.ships[STARKIT_ID][key] = normalizeStarkitLook(value);
    c.saveSettingsDebounced();
    document.dispatchEvent(new CustomEvent('starkit:look'));
}

/** Three colour dots that preview a look. */
function starkitSwatch(value) {
    return `<span class="starkit-sw starkit-sw-${value}" aria-hidden="true"><i></i><i></i><i></i></span>`;
}

/** The Look dropdown, ready to drop into the settings drawer. */
function buildStarkitLookControls() {
    const box = document.createElement('div');
    box.className = 'starkit-look';
    let openKey = null;
    const paint = () => {
        box.innerHTML = '<div class="starkit-look-title">Look <small>this extension only</small></div>' + STARKIT_LOOKS.map(look => {
            const current = getStarkitLook(look.key);
            const theme = STARKIT_THEMES.find(t => t.value === current);
            const open = openKey === look.key;
            const options = STARKIT_THEMES.map(t => `
                <button type="button" role="option" class="starkit-dd-opt${t.value === current ? ' is-on' : ''}" data-key="${look.key}" data-value="${t.value}" aria-selected="${t.value === current}">
                    ${starkitSwatch(t.value)}<span class="starkit-dd-text"><b>${t.name}</b><small>${t.note}</small></span><i class="fa-solid fa-check starkit-dd-check" aria-hidden="true"></i>
                </button>`).join('');
            return `<div class="starkit-look-row">
                <div class="starkit-look-text"><span>${look.label}</span><small>${look.hint}</small></div>
                <div class="starkit-dd${open ? ' is-open' : ''}">
                    <button type="button" class="starkit-dd-btn" data-toggle="${look.key}" aria-haspopup="listbox" aria-expanded="${open}" aria-label="${look.label}: ${theme.name}">
                        ${starkitSwatch(current)}<span class="starkit-dd-name">${theme.name}</span><i class="fa-solid fa-chevron-down starkit-dd-chev" aria-hidden="true"></i>
                    </button>
                    <div class="starkit-dd-menu" role="listbox" aria-label="${look.label}"${open ? '' : ' hidden'}>${options}</div>
                </div>
            </div>`;
        }).join('');
    };
    box.addEventListener('click', event => {
        const toggle = event.target.closest('.starkit-dd-btn');
        if (toggle) {
            openKey = openKey === toggle.dataset.toggle ? null : toggle.dataset.toggle;
            paint();
            box.querySelector('.starkit-dd.is-open .starkit-dd-opt.is-on')?.focus();
            return;
        }
        const option = event.target.closest('.starkit-dd-opt');
        if (option) {
            openKey = null;
            setStarkitLook(option.dataset.key, option.dataset.value);
            box.querySelector(`.starkit-dd-btn[data-toggle="${option.dataset.key}"]`)?.focus();
        }
    });
    box.addEventListener('keydown', event => {
        if (event.key === 'Escape' && openKey) {
            // Close the menu, not SillyTavern's drawer.
            event.stopPropagation();
            const key = openKey;
            openKey = null;
            paint();
            box.querySelector(`.starkit-dd-btn[data-toggle="${key}"]`)?.focus();
        }
    });
    document.addEventListener('pointerdown', event => {
        if (openKey && !box.contains(event.target)) {
            openKey = null;
            paint();
        }
    });
    document.addEventListener('starkit:look', paint);
    paint();
    return box;
}

// ─── Start ───────────────────────────────────────────────────────────

let eventsOk = true;

jQuery(async () => {
    try {
        getSettings();
        const html = await (await fetch(new URL('./settings.html', import.meta.url))).text();
        $('#extensions_settings2').append(html);
        $('#slb_settings > .inline-drawer > .inline-drawer-content').append(buildStarkitLookControls());
        applyStarkitStyle();
        showBranchTag();
        bindUI();
        loadSettingsIntoUI();
        addWandButton();

        const { eventSource, event_types } = ctx();
        eventsOk = !!event_types.WORLDINFO_ENTRIES_LOADED;
        if (eventsOk) eventSource.on(event_types.WORLDINFO_ENTRIES_LOADED, onEntriesLoaded);
        else console.warn(LOG, 'This SillyTavern has no WORLDINFO_ENTRIES_LOADED event; Smart recall and attached lorebooks need a newer SillyTavern.');
        eventSource.on(event_types.CHAT_CHANGED, onChatChanged);
        eventSource.on(event_types.MESSAGE_RECEIVED, onMessageReceived);
        eventSource.on(event_types.GENERATION_STARTED, (type, _opts, dryRun) => { genInfo = { type: type || 'normal', dryRun: !!dryRun }; });
        for (const ev of [event_types.GENERATION_ENDED, event_types.GENERATION_STOPPED]) if (ev) eventSource.on(ev, () => { genInfo = null; setTimeout(renderStatus, 0); });
        if (event_types.WORLDINFO_UPDATED) eventSource.on(event_types.WORLDINFO_UPDATED, () => renderChat());
        if (event_types.APP_READY) eventSource.on(event_types.APP_READY, () => { addWandButton(); renderAll(); });
        renderAll();
        log('Loaded.');
    } catch (e) {
        console.error(LOG, 'Failed to start:', e);
    }
});
