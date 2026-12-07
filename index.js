// Stage Directions
// Steers a character away from echoing her own recent phrases, reminds her what she has already
// said, and pins the player's out-of-character orders so the model keeps following them after the
// message that gave them scrolls away.
//
// It only ever adds to the prompt or to the backend's phrase bans before a reply is written. It
// never stops a reply early and never edits, trims or reorders what the model wrote.
//
// No imports: everything comes from SillyTavern.getContext(), so the same file also runs when
// pasted into the browser console for testing.

const MODULE = 'stage_directions';
const ORDERS_KEY = `${MODULE}_orders`;
const IN_CHAT = 1;
const ROLE_SYSTEM = 0;

const DEFAULTS = Object.freeze({
    enabled: true,
    allCharacters: false,
    characters: ['Judy Hopps.png', 'Judy Hopps1.png'],
    tagBans: false,           // phrase-ban action tags inside her speech ("..." *she nods* "...") while she writes
    echoGuard: true,          // ban phrases she has already repeated
    echoLookback: 6,          // how many of her recent replies to compare
    echoMaxBans: 24,
    openerBans: true,         // ban the way her last few replies opened
    alreadySaid: true,        // remind her what she said in her last few replies so she moves on
    alreadySaidCount: 5,
    ordersEnabled: true,
    ordersDepth: 0,
    debug: false,
});

// settings left by earlier versions, which also reshaped replies
const RETIRED = ['shape', 'stopAfterSpeech', 'softBans'];

// An asterisk right against a quote: an action tag inside the speech ("Fine," *she nods* "go").
// Banned, the model writes on without it; nothing is removed from what it has written.
const TAG_BANS = ['" *', '"*', '* "', '*"'];

const STOPWORDS = new Set(`a an the and or but if then so of to in on at by for with from into onto as is are was were be been being am
i me my mine you your yours he him his she her hers it its we us our they them their this that these those there here what which who
whom whose when where why how not no do does did done have has had having will would can could should shall may might must just than
too very also up down out over again all any some each more most such only own same both few other don't doesn't didn't isn't aren't
wasn't weren't won't wouldn't can't couldn't shouldn't i'm you're he's she's it's we're they're i've you've we've they've i'll you'll
he'll she'll we'll they'll i'd you'd he'd she'd we'd they'd that's there's what's let's yeah okay ok oh like got get gets one going
gonna want know think right now even still back off about through around because while before after until`.split(/\s+/));

// A sentence that asks without a question mark.
const ASKING_RE = /\b(i (want|need) to know|tell me|i'?m asking|answer me)\b/i;

// Order text that sounds like a rule for the rest of the chat rather than a one-time request.
const STANDING_RE = /\b(from now on|stop|don'?t|do not|never|always|keep|no more|quit|remember|avoid|make sure|every (time|reply|message|turn)|any ?more|less|more|shorter|longer|stay|only)\b/i;
const ORDER_RES = [
    /\(\(([\s\S]+?)\)\)/g,
    /\(\s*OOC\s*[:\-–]\s*([\s\S]+?)\)/gi,
    /\[\s*OOC\s*[:\-–]?\s*([\s\S]+?)\]/gi,
    /(?:^|\n)\s*OOC\s*[:\-–]\s*([^\n]+)/gi,
];

const state = window.__stageDirections = window.__stageDirections || {};
const ctx = () => SillyTavern.getContext();

function settings() {
    const all = ctx().extensionSettings;
    if (!all[MODULE]) all[MODULE] = structuredClone(DEFAULTS);
    const s = all[MODULE];
    for (const [k, v] of Object.entries(DEFAULTS)) if (s[k] === undefined) s[k] = structuredClone(v);
    for (const k of RETIRED) delete s[k];
    // version 2: the already-said note looks back five replies instead of three (a question asked
    // every fourth reply slipped past it); a value the user changed themselves is kept
    if (!(s.version >= 2)) { if (s.alreadySaidCount === 3) s.alreadySaidCount = 5; s.version = 2; }
    return s;
}

function log(...args) { if (settings().debug) console.log('[StageDirections]', ...args); }

function currentAvatar() {
    const c = ctx();
    if (c.groupId) return null;
    return c.characters?.[c.characterId]?.avatar ?? null;
}

function inScope() {
    const s = settings();
    if (!s.enabled) return false;
    if (s.allCharacters) return true;
    const av = currentAvatar();
    return !!av && s.characters.includes(av);
}

// ---------------------------------------------------------------- reading her replies

/** N = *narration* paragraph, D = "speech" paragraph, O = anything else. */
function kindOf(p) {
    if (/^[*_]/.test(p)) return 'N';
    if (/^["“]/.test(p)) return 'D';
    return 'O';
}

// ---------------------------------------------------------------- echo guard

function words(text) {
    return (String(text).toLowerCase().replace(/[‘’]/g, '\'').match(/[a-z][a-z']*/g) || [])
        .map(w => w.replace(/'+$/, ''));
}

function ngrams(text, min = 3, max = 5) {
    const out = new Set();
    // within one clause only: a ban is matched against the literal text, so a phrase that runs
    // across a full stop or a comma ("the saddlebag. Her ears") could never match anything
    for (const clause of String(text).split(/[.!?,;:…—–"“”*()\[\]\n]+/)) {
        const w = words(clause);
        for (let n = min; n <= max; n++) {
            for (let i = 0; i + n <= w.length; i++) {
                const g = w.slice(i, i + n);
                if (g.every(x => STOPWORDS.has(x))) continue;
                if (STOPWORDS.has(g[0]) && STOPWORDS.has(g[n - 1]) && g.filter(x => !STOPWORDS.has(x)).length < 2) continue;
                out.add(g.join(' '));
            }
        }
    }
    return out;
}

/**
 * Names in the story: everyone who has spoken, plus words written with a capital letter in the
 * middle of a sentence. A ban on a phrase holding a name makes the model misspell the name to
 * get around it ("Alderic"), so such phrases are never banned.
 */
function storyNames() {
    const c = ctx();
    const names = new Set();
    const add = n => { for (const w of String(n || '').toLowerCase().match(/[a-z][a-z']*/g) || []) names.add(w.replace(/'s$/, '')); };
    add(c.name1); add(c.name2);
    for (const m of c.chat.slice(-40)) {
        add(m.name);
        for (const hit of String(m.mes || '').matchAll(/[a-z,;:—–-]\s+["“*_]?([A-Z][a-z]{2,})/g)) add(hit[1]);
    }
    return names;
}

function hasName(phrase, names) {
    return String(phrase).toLowerCase().match(/[a-z][a-z']*/g)?.some(w => names.has(w.replace(/'s$/, ''))) ?? false;
}

/**
 * An opener holding a name keeps only the words before the name: `"Hey Cade` becomes `"Hey`, so a
 * reply after reply that starts by calling someone is still steered elsewhere, and the name itself is
 * never banned. An opener that starts with the name gives nothing.
 */
function openerWithoutName(opener, names) {
    if (!hasName(opener, names)) return opener;
    const lead = opener[0];
    const kept = [];
    for (const w of opener.slice(1).split(/\s+/)) {
        const bare = w.toLowerCase().replace(/[^a-z']/g, '').replace(/'s$/, '');
        if (names.has(bare)) break;
        kept.push(w.replace(/[,.!?;:]+$/, ''));
    }
    const text = kept.join(' ');
    return text.replace(/[^A-Za-z]/g, '').length >= 2 ? lead + text : null;
}

/**
 * Phrases that appear in two or more of her recent replies. A phrase holding a word the player
 * used lately is left alone: that is the scene's own vocabulary ("of the mill", "the iron ring"),
 * and banning it only makes the model mangle the word.
 */
function repeatedPhrases(replies, playerText, max, names = new Set()) {
    const df = new Map();
    for (const r of replies) for (const g of ngrams(r)) df.set(g, (df.get(g) || 0) + 1);
    const sceneWords = new Set(words(playerText).filter(w => w.length >= 3 && !STOPWORDS.has(w)));
    const usesScene = g => g.split(' ').some(w => sceneWords.has(w));
    const ranked = [...df].filter(([g, d]) => d >= 2 && !usesScene(g) && !hasName(g, names))
        .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length);
    const chosen = [];
    for (const [g] of ranked) {
        if (chosen.some(c => g.includes(c) || c.includes(g))) continue;
        chosen.push(g);
        if (chosen.length >= max) break;
    }
    return chosen;
}

/**
 * The first words of her narration and of her speech in each recent reply, with the opening
 * asterisk or quote kept, so the ban only bites at the start of a paragraph: "Can you" stays
 * free in the middle of a sentence, only a reply opening on `"Can you` is steered elsewhere.
 */
function openers(replies) {
    const out = new Set();
    for (const r of replies) {
        const paras = String(r).split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);
        const n = paras.find(p => kindOf(p) === 'N' && p.startsWith('*'));
        const d = paras.find(p => kindOf(p) === 'D');
        if (n) {
            const w = n.replace(/^\*+/, '').split(/\s+/).slice(0, 3).join(' ').replace(/[*_]+$/, '');
            if (w.split(' ').length === 3) out.add('*' + w);
        }
        if (d) {
            const q = d[0];
            // only the spoken words: stop at the closing quote or an action tag
            const w = d.slice(1).split(/["”*_]/)[0].trim().split(/\s+/).slice(0, 2).join(' ');
            if (w.length >= 5) out.add(q + w);
        }
    }
    return [...out];
}

/**
 * What she has already said in her last few replies, newest first: the opening of each speech,
 * plus every question she asked anywhere in it. Asking the same question again is the most
 * common way the model goes round in circles, and those questions sit mid-paragraph.
 */
function saidLines(replies, count) {
    const out = [];
    const clip = s => (s.length > 140 ? s.slice(0, 140).replace(/\s+\S*$/, '') + '…' : s);
    const seen = new Set();
    const push = s => { const k = s.toLowerCase(); if (s.length >= 8 && !seen.has(k)) { seen.add(k); out.push(s); } };
    for (const r of replies.slice(0, count)) {
        // everything she said out loud, wherever it sits: its own paragraph, or quoted inside narration
        const speech = [...String(r).matchAll(/["“]([^"“”]{2,})["”]/g)].map(m => m[1].trim()).filter(Boolean);
        if (!speech.length) continue;
        const body = speech.join(' ').replace(/[*_"“”]/g, '');
        const sentences = body.split(/(?<=[.!?…])\s+/).map(s => s.trim()).filter(Boolean);
        // the opening, long enough to carry a point ("Cade. No." alone says nothing)
        let n = 1;
        while (n < Math.min(3, sentences.length) && sentences.slice(0, n).join(' ').length < 50) n++;
        push(clip(sentences.slice(0, n).join(' ')));
        // a question can also come as a demand: "I want to know if she's alive."
        for (const q of sentences.slice(n).filter(s => s.endsWith('?') || ASKING_RE.test(s)).slice(0, 3)) push(clip(q));
    }
    return out.slice(0, 14);
}

function refreshAlreadySaid(excludeIndex = -1) {
    const c = ctx();
    const s = settings();
    let text = '';
    if (s.enabled && s.alreadySaid && inScope()) {
        const lines = saidLines(recentReplies(excludeIndex), s.alreadySaidCount);
        if (lines.length) {
            text = `[${c.name2} already said and asked these in her last replies. Everyone heard her, even if nobody answered: she doesn't say them again to anyone, circle back to them in other words, or re-ask these questions. She says something new, or does something instead: when she has nothing new to say, the reply is narration only.\n`
                + lines.map(l => `- "${l}"`).join('\n') + ']';
        }
    }
    c.setExtensionPrompt(`${MODULE}_said`, text, IN_CHAT, 0, false, ROLE_SYSTEM);
    state.lastSaid = text;
}

function recentReplies(excludeIndex) {
    const c = ctx();
    const s = settings();
    const out = [];
    for (let i = c.chat.length - 1; i >= 0 && out.length < s.echoLookback; i--) {
        const m = c.chat[i];
        if (i === excludeIndex || !m || m.is_user || m.is_system || m.extra?.type === 'narrator') continue;
        if (m.name !== c.name2) continue;
        out.push(m.mes || '');
    }
    return out;
}

function recentPlayerText() {
    const c = ctx();
    return c.chat.slice(-12).filter(m => m.is_user).map(m => m.mes || '').join('\n');
}

// ---------------------------------------------------------------- standing orders

function chatOrders() {
    const meta = ctx().chatMetadata;
    if (!meta) return { standing: [], once: [] };
    if (!meta[MODULE]) meta[MODULE] = { standing: [], once: [] };
    meta[MODULE].standing ??= [];
    meta[MODULE].once ??= [];
    return meta[MODULE];
}

function extractOrders(text) {
    const found = [];
    const src = String(text || '');
    for (const re of ORDER_RES) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(src))) found.push(m[1].trim());
    }
    const whole = src.match(/^\s*\[([\s\S]+)\]\s*$/);
    if (whole && !/^\s*OOC/i.test(whole[1])) found.push(whole[1].trim());
    return [...new Set(found)].filter(t => t.length >= 3 && t.length <= 500);
}

function refreshOrdersPrompt() {
    const c = ctx();
    const s = settings();
    const o = chatOrders();
    const lines = [];
    if (s.enabled && s.ordersEnabled && inScope()) {
        if (o.standing.length) {
            lines.push('[The player\'s standing instructions. Follow every one of them in this reply and from now on:');
            for (const t of o.standing) lines.push(`- ${t}`);
            lines.push(']');
        }
        if (o.once.length) {
            lines.push('[The player\'s instruction for this reply:');
            for (const t of o.once) lines.push(`- ${t}`);
            lines.push(']');
        }
    }
    c.setExtensionPrompt(ORDERS_KEY, lines.join('\n'), IN_CHAT, s.ordersDepth, false, ROLE_SYSTEM);
    renderOrders();
}

async function addOrder(text, standing = true) {
    const o = chatOrders();
    const list = standing ? o.standing : o.once;
    if (!list.includes(text)) list.push(text);
    await ctx().saveMetadata();
    refreshOrdersPrompt();
}

async function removeOrder(index) {
    const o = chatOrders();
    if (index === 'all') { o.standing = []; o.once = []; }
    else o.standing.splice(index, 1);
    await ctx().saveMetadata();
    refreshOrdersPrompt();
}

// ---------------------------------------------------------------- generation hooks

function onGenerationStarted(type, _options, dryRun) {
    if (dryRun) return;
    state.armed = ['quiet', 'impersonate'].includes(type) || !inScope()
        ? null
        : { type: type || 'normal', at: Date.now() };
    if (state.armed) {
        const c = ctx();
        refreshAlreadySaid(['swipe', 'regenerate'].includes(state.armed.type) ? c.chat.length - 1 : -1);
    }
}

function onSettingsReady(params) {
    const a = state.armed;
    if (!a || Date.now() - a.at > 120000 || !inScope()) return;
    const s = settings();
    const bans = [];
    if (s.tagBans) bans.push(...TAG_BANS);
    if (s.echoGuard) {
        const c = ctx();
        const exclude = ['swipe', 'regenerate'].includes(a.type) ? c.chat.length - 1 : -1;
        const replies = recentReplies(exclude);
        const names = storyNames();
        const echo = repeatedPhrases(replies, recentPlayerText(), s.echoMaxBans, names);
        const open = s.openerBans ? [...new Set(openers(replies.slice(0, 4)).map(o => openerWithoutName(o, names)).filter(Boolean))] : [];
        bans.push(...echo, ...open);
        state.lastEcho = { echo, open };
    }
    if (bans.length) params.banned_strings = [...new Set([...(params.banned_strings || []), ...bans])];
    state.lastBans = bans;
    log('bans', bans);
}

// The reply itself is never touched here: this only spends the one-time orders it was written for.
async function onMessageReceived(index, type) {
    const c = ctx();
    state.armed = null;
    if (type === 'first_message') return;
    const m = c.chat[index];
    if (!m || m.is_user || m.is_system || !inScope()) return;
    const o = chatOrders();
    if (o.once.length) { o.once = []; await c.saveMetadata(); refreshOrdersPrompt(); }
}

async function onMessageSent(index) {
    const s = settings();
    if (!s.enabled || !s.ordersEnabled || !inScope()) return;
    const m = ctx().chat[index];
    if (!m?.is_user) return;
    const found = extractOrders(m.mes);
    if (!found.length) return;
    for (const t of found) {
        const standing = STANDING_RE.test(t);
        await addOrder(t, standing);
        toastr.info(standing ? `Pinned for the rest of this chat: ${t}` : `For the next reply: ${t}`, 'Stage Directions', { timeOut: 4000 });
    }
}

// ---------------------------------------------------------------- slash commands

function registerCommands() {
    const c = ctx();
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE } = c;
    if (!SlashCommandParser?.addCommandObject || !SlashCommand?.fromProps) return;
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'order',
        callback: async (_args, text) => { const t = String(text || '').trim(); if (t) await addOrder(t, true); return ''; },
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: 'instruction', typeList: [ARGUMENT_TYPE.STRING], isRequired: true })],
        helpString: 'Pin an instruction the character follows for the rest of this chat (Stage Directions).',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'orders',
        callback: async () => { const o = chatOrders(); const t = o.standing.map((x, i) => `${i + 1}. ${x}`).join('\n') || 'No standing orders in this chat.'; toastr.info(t, 'Standing orders'); return t; },
        helpString: 'List this chat\'s pinned instructions (Stage Directions).',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'order-remove',
        callback: async (_args, value) => { const v = String(value || '').trim(); await removeOrder(v === 'all' ? 'all' : Math.max(0, Number(v) - 1)); return ''; },
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: 'number from /orders, or all', typeList: [ARGUMENT_TYPE.STRING], isRequired: true })],
        helpString: 'Remove a pinned instruction by its number, or all of them (Stage Directions).',
    }));
}

// ---------------------------------------------------------------- settings panel

function renderOrders() {
    const box = document.getElementById('stage_orders_list');
    if (!box) return;
    const o = chatOrders();
    box.innerHTML = '';
    if (!o.standing.length) { box.innerHTML = '<div class="stage_muted">No pinned orders in this chat. Write ((like this)) or (OOC: like this) in a message, or add one below.</div>'; return; }
    o.standing.forEach((t, i) => {
        const row = document.createElement('div');
        row.className = 'stage_order';
        const span = document.createElement('span');
        span.textContent = t;
        const x = document.createElement('div');
        x.className = 'menu_button fa-solid fa-xmark';
        x.title = 'Remove';
        x.addEventListener('click', () => removeOrder(i));
        row.append(span, x);
        box.append(row);
    });
}

function renderScope() {
    const el = document.getElementById('stage_scope_status');
    if (!el) return;
    const s = settings();
    const av = currentAvatar();
    const on = s.allCharacters || (av && s.characters.includes(av));
    el.textContent = s.allCharacters ? 'On for every character.' : av ? (on ? `On for ${ctx().name2}.` : `Off for ${ctx().name2}.`) : 'Open a chat to choose.';
    const btn = document.getElementById('stage_scope_toggle');
    if (btn) { btn.textContent = on && !s.allCharacters ? 'Turn off for this character' : 'Turn on for this character'; btn.style.display = s.allCharacters || !av ? 'none' : ''; }
}

function buildPanel() {
    if (document.getElementById('stage_directions_settings')) return;
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host) return;
    const s = settings();
    const html = `
<div id="stage_directions_settings" class="inline-drawer">
  <div class="inline-drawer-toggle inline-drawer-header"><b>Stage Directions</b><div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div></div>
  <div class="inline-drawer-content">
    <label class="checkbox_label"><input type="checkbox" id="stage_enabled"> Enabled</label>
    <div class="stage_row"><span id="stage_scope_status"></span> <div id="stage_scope_toggle" class="menu_button"></div></div>
    <label class="checkbox_label"><input type="checkbox" id="stage_all"> Use for every character</label>
    <label class="checkbox_label"><input type="checkbox" id="stage_tags"> Keep *actions* out of her "speech" (phrase bans while she writes)</label>
    <label class="checkbox_label"><input type="checkbox" id="stage_echo"> Steer her away from her own recent phrases</label>
    <label class="checkbox_label"><input type="checkbox" id="stage_openers"> Steer her away from opening replies the same way</label>
    <label class="checkbox_label"><input type="checkbox" id="stage_said"> Remind her what she already said and asked</label>
    <label class="checkbox_label"><input type="checkbox" id="stage_orders_on"> Pin ((orders)) and (OOC: orders) for the whole chat</label>
    <hr>
    <b>Pinned orders in this chat</b>
    <div id="stage_orders_list"></div>
    <div class="stage_row"><input id="stage_order_text" class="text_pole" placeholder="e.g. stop repeating yourself"><div id="stage_order_add" class="menu_button">Pin</div></div>
    <label class="checkbox_label"><input type="checkbox" id="stage_debug"> Log to the browser console</label>
  </div>
</div>`;
    host.insertAdjacentHTML('beforeend', html);
    const bind = (id, key) => {
        const el = document.getElementById(id);
        el.checked = !!s[key];
        el.addEventListener('change', () => { settings()[key] = el.checked; ctx().saveSettingsDebounced(); refreshOrdersPrompt(); renderScope(); });
    };
    bind('stage_enabled', 'enabled');
    bind('stage_all', 'allCharacters');
    bind('stage_tags', 'tagBans');
    bind('stage_echo', 'echoGuard');
    bind('stage_openers', 'openerBans');
    bind('stage_said', 'alreadySaid');
    bind('stage_orders_on', 'ordersEnabled');
    bind('stage_debug', 'debug');
    document.getElementById('stage_scope_toggle').addEventListener('click', () => {
        const av = currentAvatar(); if (!av) return;
        const list = settings().characters;
        const i = list.indexOf(av);
        if (i >= 0) list.splice(i, 1); else list.push(av);
        ctx().saveSettingsDebounced(); refreshOrdersPrompt(); renderScope();
    });
    const add = () => { const el = document.getElementById('stage_order_text'); const t = el.value.trim(); if (t) { addOrder(t, true); el.value = ''; } };
    document.getElementById('stage_order_add').addEventListener('click', add);
    document.getElementById('stage_order_text').addEventListener('keydown', e => { if (e.key === 'Enter') add(); });
    renderScope();
    renderOrders();
}

// ---------------------------------------------------------------- start

function init() {
    const c = ctx();
    const ev = c.eventTypes;
    // remove handlers left by an earlier copy of this script (hot reload while testing)
    for (const [name, fn] of state.handlers || []) c.eventSource.removeListener(name, fn);
    state.handlers = [
        [ev.GENERATION_STARTED, onGenerationStarted],
        [ev.TEXT_COMPLETION_SETTINGS_READY, onSettingsReady],
        [ev.MESSAGE_RECEIVED, onMessageReceived],
        [ev.MESSAGE_SENT, onMessageSent],
        [ev.CHAT_CHANGED, () => { refreshOrdersPrompt(); refreshAlreadySaid(); renderScope(); }],
    ];
    // SillyTavern awaits listeners one after another, so an extension that waits on a popup
    // (MemoryBooks asking for a lorebook, say) would hold everything behind it. Orders are read
    // before anyone else sees the player's message, so they are pinned before the reply starts.
    const first = new Set([ev.MESSAGE_RECEIVED, ev.MESSAGE_SENT]);
    for (const [name, fn] of state.handlers) {
        if (first.has(name) && typeof c.eventSource.makeFirst === 'function') c.eventSource.makeFirst(name, fn);
        else c.eventSource.on(name, fn);
    }
    state.api = { repeatedPhrases, openers, openerWithoutName, extractOrders, addOrder, removeOrder, settings, recentReplies, storyNames, saidLines };
    settings();
    if (!state.commands) { registerCommands(); state.commands = true; }
    buildPanel();
    refreshOrdersPrompt();
    log('ready');
}

init();
