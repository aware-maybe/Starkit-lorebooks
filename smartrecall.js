/**
 * Starkit Lorebooks — Smart recall for lorebook entries (no embeddings)
 *
 * The same scoring Starkit Memory Clusters uses for memories, fitted to
 * ordinary lorebook entries. Each entry gets a score from five parts:
 *
 *   relevance   BM25 over the entry's text, title, keys and smart-tag keywords
 *   names       the entry's keys and aliases named in the recent messages;
 *               a name few entries share counts more than a common one, and
 *               the character's and user's own names don't count
 *   topic       the entry's topic was in play in the last few replies
 *   importance  1–10, from smart tags (5 when an entry has none)
 *   continuity  the entry was sent in the last few replies (halves each reply)
 *
 * The text tools below (stemmer, word splitter, BM25) are shared with
 * Memory Clusters' smartrecall.js.
 *
 * AGPL-3.0
 */

const STOPWORDS = new Set((
    'a an and are as at be been being but by can could did do does doing done for from had has have having he her ' +
    'here hers herself him himself his how i if in into is it its itself just me more most my myself no nor not now of ' +
    'off on once only or other our ours ourselves out over own same she should so some such than that the their theirs ' +
    'them themselves then there these they this those through to too under until up very was we were what when where ' +
    'which while who whom why will with would you your yours yourself yourselves also again about above after against ' +
    'all any because before below between both down during each few further let said says say told tell asked ask ' +
    'went go goes going got get gets one two still even back yes okay oh well like just really much many'
).split(' '));

/** Light English stemmer: enough to match "keys"/"key", "hidden"/"hide" is out of scope. */
function stem(w) {
    if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
    if (w.length > 4 && w.endsWith('ied')) return w.slice(0, -3) + 'y';
    if (w.length > 4 && w.endsWith('ies')) return w.slice(0, -3) + 'y';
    if (w.length > 4 && w.endsWith('ed')) return w.slice(0, -2);
    if (w.length > 4 && w.endsWith('es') && /(ss|sh|ch|x|z)es$/.test(w)) return w.slice(0, -2);
    if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) return w.slice(0, -1);
    return w;
}

export function normText(t) {
    // Drop accents (é → e), then put letters back together, so Japanese が stays one character for the word splitter.
    return String(t || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').normalize('NFC');
}

// The browser's word splitter knows where words start and end in every language,
// including ones written without spaces (Japanese, Chinese, Thai). Splitting on
// spaces or runs of letters would turn a whole Japanese sentence into one "word".
const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter(undefined, { granularity: 'word' }) : null;

/** The words of a text, in order, as they are written. */
export function words(text) {
    const t = String(text || '');
    if (segmenter) return [...segmenter.segment(t)].filter(x => x.isWordLike).map(x => x.segment);
    return t.match(/[\p{L}\p{N}]+(?:['’][\p{L}]+)*/gu) || [];
}

/** Cut a text after `max` words, keeping its own spacing and punctuation up to there. */
export function limitWords(text, max) {
    const t = String(text || '');
    if (!(max > 0)) return t;
    if (!segmenter) {
        const parts = t.split(/(\s+)/);
        let n = 0;
        let out = '';
        for (const part of parts) {
            if (part.trim() && ++n > max) break;
            out += part;
        }
        return out.trimEnd();
    }
    let n = 0;
    for (const x of segmenter.segment(t)) {
        if (x.isWordLike && ++n > max) return t.slice(0, x.index).trimEnd();
    }
    return t;
}

// One letter in a script written with spaces ("a", "I", "5") says nothing; one Japanese or Chinese character can be a word.
const tooShort = (w) => w.length < 2 && /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{N}]$/u.test(w);

export function tokenize(text) {
    const out = [];
    for (const raw of words(normText(text))) {
        const w = raw.replace(/['’]s$/, '').replace(/['’]/g, '');
        if (!w || tooShort(w) || STOPWORDS.has(w)) continue;
        out.push(stem(w));
    }
    return out;
}

/** Matcher for "does this name appear in the text" (whole words, accent-insensitive, any language). */
export function makeMentionMatcher(text) {
    // "Gorin's" counts as Gorin.
    const plain = (t) => words(normText(t)).map(w => w.replace(/['’]s$/, '')).join(' ');
    const hay = ` ${plain(text)} `;
    const cache = new Map();
    return (name) => {
        const n = plain(name);
        if (!n || (n.length < 2 && tooShort(n))) return false;
        if (!cache.has(n)) cache.set(n, hay.includes(` ${n} `));
        return cache.get(n);
    };
}

function bm25Scores(docTokens, queryTokens, k1 = 1.2, b = 0.75) {
    const N = docTokens.length;
    if (!N) return [];
    const avgdl = docTokens.reduce((a, d) => a + d.length, 0) / N || 1;
    const df = new Map();
    for (const d of docTokens) for (const t of new Set(d)) df.set(t, (df.get(t) || 0) + 1);
    const q = [...new Set(queryTokens)];
    return docTokens.map((d) => {
        if (!d.length) return 0;
        const tf = new Map();
        for (const t of d) tf.set(t, (tf.get(t) || 0) + 1);
        let s = 0;
        for (const t of q) {
            const f = tf.get(t);
            if (!f) continue;
            const n = df.get(t) || 0;
            const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
            s += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * d.length / avgdl));
        }
        return s;
    });
}



/** A key written as /pattern/flags is a regular expression, like in SillyTavern. */
export function keyRegex(key) {
    const m = /^\/([\s\S]+)\/([gimsuy]*)$/.exec(String(key || '').trim());
    if (!m) return null;
    try { return new RegExp(m[1], m[2].replace('g', '')); } catch { return null; }
}

/**
 * Rank lorebook entries against the recent chat.
 *
 * @param {object} p
 * @param {{id:string, text:string, names:string[][], regexes:RegExp[], importance:number, topic:string, continuity:number}[]} p.docs
 *        names: one array per thing the entry is about, [name, ...aliases]
 *        continuity: 0–1, how recently the entry was sent
 * @param {string} p.query        the recent messages
 * @param {Set<string>} p.activeTopics normalized topic names
 * @param {{relevance:number, names:number, topic:number, importance:number, continuity:number}} p.weights
 * @param {string[]} [p.ownerNames] the character's and user's names: they are in every scene, so they say nothing
 * @returns {{id:string, score:number, parts:object, named:boolean}[]} best first
 */
export function rankEntries({ docs, query, activeTopics, weights, ownerNames = [] }) {
    if (!docs.length) return [];
    const tokens = docs.map(d => tokenize(`${d.text} ${d.topic || ''} ${(d.names || []).flat().join(' ')}`));
    const raw = bm25Scores(tokens, tokenize(query));
    const max = Math.max(...raw, 0);
    const mentioned = makeMentionMatcher(query);

    const owners = new Set(ownerNames.filter(Boolean).map(n => normText(n).trim()));
    const groups = docs.map(d => (d.names || [])
        .map(names => names.filter(n => String(n || '').trim()))
        .filter(names => names.length && !names.some(n => owners.has(normText(n).trim())))
        .map(names => ({ id: normText(names[0]).trim(), names })));
    const df = new Map();
    for (const list of groups) for (const id of new Set(list.map(x => x.id))) df.set(id, (df.get(id) || 0) + 1);
    const named = docs.map(() => false);
    const nameRaw = groups.map((list, i) => {
        let sum = 0;
        for (const x of list) {
            if (x.names.some(n => mentioned(n))) { sum += Math.log(1 + docs.length / (df.get(x.id) || 1)); named[i] = true; }
        }
        for (const re of docs[i].regexes || []) {
            if (re.test(query)) { sum += Math.log(1 + docs.length); named[i] = true; }
        }
        return sum;
    });
    const nameMax = Math.max(...nameRaw, 0);

    return docs.map((d, i) => {
        const parts = {
            relevance: max > 0 ? raw[i] / max : 0,
            names: nameMax > 0 ? nameRaw[i] / nameMax : 0,
            topic: d.topic && activeTopics.has(normText(d.topic).trim()) ? 1 : 0,
            importance: Math.max(0, Math.min(1, ((Number(d.importance) || 5) - 1) / 9)),
            continuity: Math.max(0, Math.min(1, Number(d.continuity) || 0)),
        };
        const score = Object.entries(parts).reduce((a, [k, v]) => a + (Number(weights[k]) || 0) * v, 0);
        return { id: d.id, score, parts, named: named[i] };
    }).sort((a, b) => b.score - a.score);
}
