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
    feedback: true,           // 👍 / 👎 under every reply, saved in the chat file
    quietOrders: true,        // after "shut up", a note keeps her from talking to them until they speak to her
    speechEnds: false,        // phrase-ban a new paragraph right after a closing quote, so her speech ends the reply (off: two paragraphs is a suggestion, and she may say more)
    debug: false,
});

// settings left by earlier versions, which also reshaped replies. twoParagraphs was a grammar that
// allowed two paragraphs and no third: she spent both on narration and thoughts and never got to
// speak, and some swipes came back as "...".
const RETIRED = ['shape', 'stopAfterSpeech', 'softBans', 'twoParagraphs'];

// An asterisk right against a quote: an action tag inside the speech ("Fine," *she nods* "go").
// Banned, the model writes on without it; nothing is removed from what it has written.
const TAG_BANS = ['" *', '"*', '* "', '*"'];

// A line break right after a closing quote. Her replies ran narration, speech, narration, speech,
// four short paragraphs; banned, the speech is the last paragraph and she stops there or keeps
// talking. A quote inside *narration* ends in '"*', so it is not touched.
const SPEECH_END_BANS = ['"\n', '”\n', '" \n', '” \n'];

const STOPWORDS = new Set(`a an the and or but if then so of to in on at by for with from into onto as is are was were be been being am
i me my mine you your yours he him his she her hers it its we us our they them their this that these those there here what which who
whom whose when where why how not no do does did done have has had having will would can could should shall may might must just than
too very also up down out over again all any some each more most such only own same both few other don't doesn't didn't isn't aren't
wasn't weren't won't wouldn't can't couldn't shouldn't i'm you're he's she's it's we're they're i've you've we've they've i'll you'll
he'll she'll we'll they'll i'd you'd he'd she'd we'd they'd that's there's what's let's yeah okay ok oh like got get gets one going
gonna want know think right now even still back off about through around because while before after until`.split(/\s+/));

// A sentence that asks without a question mark.
const ASKING_RE = /\b(i (want|need) to know|tell me|i'?m asking|answer me)\b/i;
// The player's character telling her to be quiet. "shut u-" covers a line cut off mid-word.
const SHUSH_RE = /\b(shut (it|u|your)|be quiet|keep quiet|stay quiet|quiet down|keep (your|that) (mouth|trap) shut|not (a|one|another|a single|one more) (word|sound|peep)|stop talking|zip it|hush|(make|making) (a|any) (sound|noise)|(don'?t|do not) (scream|speak|talk|say a word|say anything|say a thing|make a sound))/i;
// Only in what the player's character says out loud, where "quiet" is an order: "sit back here
// real nice and quiet", "Quiet now, officer", "Quiet!". Narration like "they lie quiet" is left out.
// "Head down, mouth shut." is an order too when said, but "she keeps her mouth shut" in narration isn't.
const SHUSH_SPOKEN_RE = /\b(be|stay|keep|sit|stand|lie|lay|act)((\s+(real|really|nice|and|very|super|good|so|all|right|back|here|there|down|still|you|totally|dead))*)\s+quiet\b|\bquiet now\b|(^|[.!?]\s+)(quiet|silence|no talking)\s*[.!,]|\bmouths? (shut|closed)\b/i;
// Banned while she is under a "shut up": quote marks; a paragraph that doesn't open with an asterisk
// (with quotes banned, she wrote "She speaks quietly." and then her line as plain text); and saying
// that she speaks.
const QUIET_BANS = ['"', '“', '”',
    ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(l => `\n\n${l}`),
    'she speaks', 'she says', 'she whispers', 'she murmurs', 'she answers', 'she replies', 'she asks'];
// The player's narration having her speak: "she can't help but ask him", "Judy whispers".
const SPEAKS_RE = /\b(ask|asks|asking|say|says|saying|tell|tells|speak|speaks|whisper|whispers|shout|shouts|yell|yells|calls? out|scream|screams|answer|answers|reply|replies|plead|pleads|beg|begs)\b/i;
// "she can tell they won't stop" is knowing, not speaking
const KNOWS_RE = /\b(can|could|can'?t|couldn'?t|cant|couldnt) tell\b/gi;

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
    // version 3: the speech-ends ban goes off. The player wants two paragraphs as a suggestion, not
    // a rule: she can keep talking.
    if (!(s.version >= 3)) { s.speechEnds = false; s.version = 3; }
    return s;
}

// Lines taken out of the "Judy RP v2" system prompt. SillyTavern saves its whole settings file from
// whichever open tab saves last, so a tab opened before a change writes the old prompt back (it did,
// the night these were taken out). The saved preset keeps the current text: a live prompt still
// holding one of these lines is reloaded from it.
const RETIRED_PROMPT_LINES = [
    'Two paragraphs in all, with nothing after the second.',
    'and two paragraphs, never more',
];
// Lines added since. A live prompt without one that its saved preset has is just as far behind.
const PROMPT_MARKERS = [
    'Usually two paragraphs, but she can say more',
    "doesn't lecture the people holding her",
    'stays in her thoughts: she never tells the person holding her',
    'nor threatens them with what she will tell the police',
    'never as a roll call of aches in every reply',
];

function repairSystemPrompt() {
    try {
        const c = ctx();
        const live = c.powerUserSettings?.sysprompt;
        const holds = (p, line) => [p?.content, p?.post_history].some(t => String(t ?? '').includes(line));
        const stale = (p) => RETIRED_PROMPT_LINES.some(line => holds(p, line));
        if (!live?.name) return;
        const saved = c.getPresetManager?.('sysprompt')?.getPresetList?.()?.presets?.find(p => p?.name === live.name);
        if (!saved || stale(saved)) return;
        if (!stale(live) && !PROMPT_MARKERS.some(line => holds(saved, line) && !holds(live, line))) return;
        live.content = saved.content;
        if (typeof saved.post_history === 'string') live.post_history = saved.post_history;
        $('#sysprompt_content').val(live.content);
        $('#sysprompt_post_history').val(live.post_history);
        c.saveSettingsDebounced();
        console.log(`[StageDirections] the live system prompt held a line taken out of "${live.name}"; reloaded it from the saved preset`);
    } catch (e) {
        console.warn('[StageDirections] could not check the system prompt', e);
    }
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

// Small words a repeated phrase can start with. KoboldCpp enforces a ban by stepping back to where
// the phrase began and banning that first word there, so a ban on "her ankle throbs" took away "her"
// and the model wrote "the sprain in ankle throbs" (and "the ache in ribs" before that). A phrase
// starting at the word after them keeps her "her" and makes the model find another word for the rest.
const LEAD_WORDS = new Set(`a an the her his their its my your our she he they it i you we and but or so then in on at of to
into onto with from for by as against through over under behind toward towards`.split(/\s+/));

function ngrams(text, min = 3, max = 5, lead = w => LEAD_WORDS.has(w)) {
    const out = new Set();
    // within one clause only: a ban is matched against the literal text, so a phrase that runs
    // across a full stop or a comma ("the saddlebag. Her ears") could never match anything
    for (const clause of String(text).split(/[.!?,;:…—–"“”*()\[\]\n]+/)) {
        // a hyphenated word stays one word ("half-eaten"): split, the ban read "half eaten granola
        // bar", never matched what she writes, and she came out with "the half-eated granola bar"
        const w = (clause.toLowerCase().replace(/[‘’]/g, '\'').match(/[a-z][a-z']*(?:-[a-z][a-z']*)*/g) || [])
            .map(x => x.replace(/'+$/, ''));
        for (let n = min; n <= max; n++) {
            for (let i = 0; i + n <= w.length; i++) {
                let g = w.slice(i, i + n);
                while (g.length && lead(g[0])) g = g.slice(1);
                // two content words after the small ones are dropped are still specific ("ankle throbs")
                if (g.length < 2) continue;
                if (g.every(x => STOPWORDS.has(x))) continue;
                if (STOPWORDS.has(g[0]) && STOPWORDS.has(g[g.length - 1]) && g.filter(x => !STOPWORDS.has(x)).length < 2) continue;
                if (g.length === 2 && g.some(x => STOPWORDS.has(x))) continue;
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
 * An opener holding a name keeps only the words before the name: `What do you want, Cade` becomes
 * `What do you want`, so the name itself is never banned. Fewer than two words left would be banned
 * everywhere they appear, so that gives nothing.
 */
function openerWithoutName(opener, names) {
    if (!hasName(opener, names)) return opener;
    const kept = [];
    for (const w of opener.split(/\s+/)) {
        const bare = w.toLowerCase().replace(/[^a-z']/g, '').replace(/'s$/, '');
        if (names.has(bare)) break;
        kept.push(w.replace(/[,.!?;:]+$/, ''));
    }
    const text = kept.join(' ');
    return kept.length >= 2 && text.replace(/[^A-Za-z]/g, '').length >= 2 ? text : null;
}

/**
 * Phrases that appear in two or more of her recent replies. A phrase holding a word the player
 * used lately is left alone: that is the scene's own vocabulary ("of the mill", "the iron ring"),
 * and banning it only makes the model mangle the word.
 */
function repeatedPhrases(replies, playerText, max, names = new Set()) {
    // Words in half or more of her recent replies are the scene's own nouns too (ankle, ribs, badge,
    // road), even when the player never wrote them. A phrase isn't started on one: banned, "ankle
    // throbs" broke a sentence off at "Her sprained", while "throbs steady" only makes her find
    // another verb.
    const wordDf = new Map();
    for (const r of replies) for (const w of new Set(words(r))) wordDf.set(w, (wordDf.get(w) || 0) + 1);
    const common = new Set([...wordDf].filter(([w, d]) => !STOPWORDS.has(w) && d >= Math.max(3, replies.length / 2)).map(([w]) => w));
    const df = new Map();
    for (const r of replies) for (const g of ngrams(r, 3, 5, w => LEAD_WORDS.has(w) || common.has(w))) df.set(g, (df.get(g) || 0) + 1);
    const sceneWords = new Set(words(playerText).filter(w => w.length >= 3 && !STOPWORDS.has(w)));
    // "two coffees" in his message makes "coffee" the scene's word too
    const usesScene = g => g.split(/[ -]/).some(w => sceneWords.has(w) || sceneWords.has(w + 's') || sceneWords.has(w + 'es') || sceneWords.has(w.replace(/e?s$/, '')));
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
 * The first three words of her narration and of her speech in each recent reply, without the
 * asterisk or quote in front of them.
 *
 * They used to keep it (`*She sits very`, `"What's the`), so the ban would only bite at the start of
 * a paragraph. But KoboldCpp enforces a ban by stepping back to where the phrase began and banning
 * the token there, and that token was the asterisk or the quote. Without them the model often just
 * ended the reply: at the very start that gave an empty reply (1 in 4 in a test on the player's
 * chat, none without the punctuation), and before her speech a reply that stops before she says
 * anything. Banned as plain words, the step back lands on the first word, and she opens with another.
 */
function openers(replies) {
    const out = new Set();
    const firstWords = (text) => text.trim().split(/\s+/).slice(0, 3).map(w => w.replace(/[*_"“”]+/g, '')).join(' ').replace(/[,.!?;:—–-]+$/, '');
    for (const r of replies) {
        const paras = String(r).split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);
        const n = paras.find(p => kindOf(p) === 'N' && p.startsWith('*'));
        const d = paras.find(p => kindOf(p) === 'D');
        if (n) {
            const w = firstWords(n.replace(/^\*+/, ''));
            if (w.split(' ').length === 3) out.add(w);
        }
        if (d) {
            // only the spoken words: stop at the closing quote or an action tag
            const w = firstWords(d.slice(1).split(/["”*_]/)[0]);
            if (w.split(' ').length === 3 && w.length >= 8) out.add(w);
        }
    }
    return [...out];
}

/**
 * What she has already said in her last few replies, newest first: the opening of each thing she
 * said out loud (a reply often makes two or three points, one per quoted paragraph, and the
 * second one is as likely to come back as the first), plus every question she asked anywhere in
 * it. Asking the same question again is the most common way the model goes round in circles.
 */
function saidLines(replies, count) {
    const out = [];
    const clip = s => (s.length > 140 ? s.slice(0, 140).replace(/\s+\S*$/, '') + '…' : s);
    const seen = new Set();
    const push = s => { const k = s.toLowerCase(); if (s.length >= 8 && !seen.has(k)) { seen.add(k); out.push(s); } };
    const sentencesOf = text => text.replace(/[*_"“”]/g, '').split(/(?<=[.!?…])\s+/).map(s => s.trim()).filter(Boolean);
    for (const r of replies.slice(0, count)) {
        // everything she said out loud, wherever it sits: its own paragraph, or quoted inside narration
        const speech = [...String(r).matchAll(/["“]([^"“”]{2,})["”]/g)].map(m => m[1].trim()).filter(Boolean);
        for (const said of speech.slice(0, 3)) {
            const sentences = sentencesOf(said);
            if (!sentences.length) continue;
            // the opening, long enough to carry a point ("Cade. No." alone says nothing)
            let n = 1;
            while (n < Math.min(3, sentences.length) && sentences.slice(0, n).join(' ').length < 50) n++;
            push(clip(sentences.slice(0, n).join(' ')));
            // a question can also come as a demand: "I want to know if she's alive."
            for (const q of sentences.slice(n).filter(s => s.endsWith('?') || ASKING_RE.test(s)).slice(0, 2)) push(clip(q));
        }
    }
    return out.slice(0, 16);
}

// Her own body, as her replies describe it: "her jaw still stings", "her wrists ache".
const BODY_RE = /\bher (?:own |left |right |bound |tied |aching |sore |good |bad )?(jaw|wrists?|ankles?|pulse|heart(?:beat)?|chest|throat|ears?|stomach|gut|breath(?:ing)?|lips?|ribs|spine|teeth|shoulders?|knees?|legs?|tail|nose|whiskers|palms?|fingers)\b/gi;

/**
 * The parts of her body that at least two of her last three replies dwelt on. The model reaches
 * for the same ones every turn (her jaw stings, aches, throbs), and the reply reads as a rerun.
 */
function bodyRepeats(replies) {
    const counts = new Map();
    const shown = new Map();
    for (const r of replies.slice(0, 3)) {
        const found = new Set();
        for (const m of String(r).matchAll(BODY_RE)) {
            const word = m[1].toLowerCase();
            const key = word.replace(/beat$|ing$/, '').replace(/s$/, '');
            found.add(key);
            if (!shown.has(key)) shown.set(key, word);
        }
        for (const k of found) counts.set(k, (counts.get(k) || 0) + 1);
    }
    return [...counts].filter(([, n]) => n >= 2).map(([k]) => `her ${shown.get(k)}`);
}

/**
 * Cydonia's narration habits. Each one is fine once; it reads as a rerun when it is in reply after
 * reply ("She stays very still… Her voice stays flat… Her ankle throbs… And waits."), and in a long
 * chat the model copies its own earlier replies, so a prompt alone does not stop it. They come in
 * too many small variants for the repeated-phrase bans to catch, so a habit is banned as a whole
 * once two of her last four replies show it. Its first use is never banned.
 * No ban starts on "her" or on a body part: KoboldCpp's ban lands on the first word, and with "her"
 * taken away she wrote "the sprain in ankle throbs", with "ankle" taken away she broke off at "Her
 * sprained". They start on the verb or the word after it, so she only picks another way to go on.
 */
const HABITS = [
    { re: /\b(very|perfectly|completely|utterly) still\b|\b(stays?|sits?|stands?|lies|keeps?|kept|stayed|sat|stood|goes|went) still\b|\bdoesn'?t move\b|\bstays put\b/i,
        bans: ['very still', 'perfectly still', 'stays still', 'sits still', 'keeps still', "doesn't move", 'stays put'] },
    // "She says it flat." and "*Waiting.*" closed reply after reply in a long chat, so like the
    // aches one use keeps them out of her next replies (three here: they are pure tics).
    { re: /\bvoice[^.*"]{0,25}\bflat\b|\bflatly\b|(^|[.*!?]\s*)flat\.|\b(says?|said) it flat\b/i,
        within: 3, times: 1,
        bans: ['stays flat', 'is flat', 'comes out flat', 'flatly', ' flat.', 'and flat', 'flat and', 'it flat'] },
    { re: /\bvoice[^.*"]{0,25}\b(steady|level|even)\b|\b(low|quiet) and (steady|even|level)\b/i,
        bans: ['stays steady', 'stays low', 'stays level', 'stays even', 'and steady', ' steady.'] },
    { re: /\b(and|she) waits\b|\bwaiting\.|(^|[.*!?]\s*)waits\./i,
        within: 3, times: 1,
        // not " waits.": a ban that ends on the full stop left a test reply ending at "She wait"
        bans: [' waits', ' waiting', 'and waits'] },
    { re: /\bcount(s|ing)? (the|her|each|every|his)\b/i,
        bans: ['counts the', 'counts her', 'counts each', 'counting the', 'counting her'] },
    // Her injuries came back in nearly every reply, each time worded a little differently ("Her
    // ankle throbs", "a dull throb", "sends dull pulses up her leg", "Her ribs hurt"), so one mention
    // is enough to keep them out of her next two replies. " throb" also covers "a dull throb".
    { re: /\b(throbs?|throbbing)\b|\b(ribs|ankle|wrist|shoulder|leg)\b[^.*"]{0,25}\b(aches?|aching|hurts?|burns?|stings?|pulses?|pulsing|protests?|screams?|screaming|grinds?)\b|\b(dull|sharp) (pulse|ache|jolt|pain|spike)\b|\bpain in her (ribs|ankle|shoulder|wrist|leg)\b|\bevery (shallow )?breath\b/i,
        within: 2, times: 1,
        // KoboldCpp only catches a ban that ends where a token ends: " ache" never stopped " aches",
        // which is one token, so every form is listed.
        bans: [' throb', ' throbs', ' throbbing', ' throbbed', ' ache', ' aches', ' aching', ' ached', ' pulse', ' pulses', ' pulsing', ' hurt', ' hurts', ' hurting',
            'every breath', 'each breath', 'shallow breath', 'dull jolt', 'sharp jolt'] },
    { re: /\b(keeps?|keeping|kept) her eyes (on|locked)\b|\beyes stay (on|locked|fixed)\b/i,
        bans: ['keeps her eyes', 'keeping her eyes', 'stay locked on', 'stay on the', 'stay on his'] },
    { re: /\bhands? (stay |resting |loose |flat )?(visible|loose|on her knees|flat on)\b/i,
        bans: ['on her knees', 'in her lap', ' visible.', 'visible on', 'loose on', 'loose in'] },
];

/** Bans for the habits her last replies show: two of the last four, unless a habit says otherwise. */
function habitBans(replies) {
    const out = [];
    for (const h of HABITS) {
        const recent = replies.slice(0, h.within || 4);
        if (recent.filter(r => h.re.test(String(r))).length >= (h.times || 2)) out.push(...h.bans);
    }
    return out;
}

function listOf(items) {
    return items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

function refreshAlreadySaid(excludeIndex = -1) {
    const c = ctx();
    const s = settings();
    let text = '';
    if (s.enabled && s.alreadySaid && inScope()) {
        const replies = recentReplies(excludeIndex);
        const lines = saidLines(replies, s.alreadySaidCount);
        // It used to add "when she has nothing new to say, she says nothing": in a long captive scene
        // she took that as leave to go silent, even when asked something straight out.
        if (lines.length) {
            text = `[${c.name2} already said and asked these in her last replies. Everyone heard her, even if nobody answered: she doesn't say them again to anyone, circle back to them in other words, re-ask these questions or restate these conclusions. When she speaks, she says something new: an answer to what was just said, a new question, what she thinks now.\n`
                + lines.map(l => `- "${l}"`).join('\n') + ']';
        }
    }
    c.setExtensionPrompt(`${MODULE}_said`, text, IN_CHAT, 0, false, ROLE_SYSTEM);
    state.lastSaid = text;
}

/**
 * Whether she is under a "shut up" right now, and who said it. The order stands from the player's
 * message that gave it until a later player message says something else out loud (text outside
 * *asterisks*) or narrates her speaking. Messages of pure narration ("he keeps driving") leave it
 * standing. Only the player's messages are read: her own replies never lift it.
 */
function quietOrder() {
    const c = ctx();
    const first = String(c.name2 || '').split(/\s+/)[0];
    const herRe = new RegExp(`\\b(she|${first.replace(/[^\w]/g, '') || 'she'})\\b`, 'i');
    let seen = 0;
    for (let i = c.chat.length - 1; i >= 0 && seen < 8; i--) {
        const m = c.chat[i];
        if (!m?.is_user || m.is_system) continue;
        seen++;
        let text = String(m.mes || '');
        // an asterisk left open ("*they walk right past their hiding spot(") still opens narration
        if ((text.match(/\*/g) || []).length % 2) text += '*';
        const narration = [...text.matchAll(/\*([^*]+)\*/g)].map(x => x[1]).join(' ');
        const spoken = text.replace(/\*[^*]*\*/g, ' ').replace(/\s+/g, ' ').trim();
        // the player narrating her speaking lifts it: what the player narrates happens
        const hasHerSpeaking = s => { const t = s.replace(KNOWS_RE, ''); return herRe.test(t) && SPEAKS_RE.test(t.slice(t.search(herRe))); };
        if (narration.split(/(?<=[.!?])\s+/).some(hasHerSpeaking)) return null;
        // "Don't. Make. A sound." is the same order said slowly
        const flat = s => s.replace(/[.!?,…]+\s+(?=\w)/g, ' ');
        if (SHUSH_RE.test(spoken) || SHUSH_RE.test(flat(spoken)) || SHUSH_SPOKEN_RE.test(spoken) || SHUSH_RE.test(narration)) {
            // quote the order itself, not whatever the message opened with
            const lines = text.replace(/\*[^*]*\*/g, '\n').split(/(?<=[.!?])\s+|\n+/).map(x => x.trim()).filter(Boolean);
            const order = lines.find(x => SHUSH_RE.test(x) || SHUSH_SPOKEN_RE.test(x))
                || text.replace(/\*[^*]*\*/g, '\n').split(/\n+/).map(x => x.trim()).find(x => SHUSH_RE.test(flat(x))) || '';
            return { by: m.name || 'They', words: order.length > 80 ? order.slice(0, 80).replace(/\s+\S*$/, '') + '…' : order };
        }
        // A line naming the one who gave the order ("You Cade?" from a driver) is someone else talking
        // to them, not them speaking to her again: the order stands. Without this she told the driver
        // she was being kidnapped, right after "Not a word when the car pulls up".
        const self = String(m.name || '').split(/\s+/)[0].replace(/[^\w]/g, '');
        if (/[a-z]{2,}/i.test(spoken) && !(self && new RegExp(`\\b${self}\\b`, 'i').test(spoken))) return null;
    }
    return null;
}

function refreshQuiet() {
    const c = ctx();
    const s = settings();
    let text = '';
    if (s.enabled && s.quietOrders && inScope()) {
        const q = quietOrder();
        if (q) {
            const said = q.words ? ` ("${q.words}")` : '';
            text = `[${q.by} told ${c.name2} to keep quiet${said}, and has not spoken to her since. She says nothing out loud to ${q.by}: no pleading, warning, bargaining or questions, not even in a whisper, and a question from ${q.by} ("Got it?") gets a nod at most. Her reply is what she does and notices, then her thoughts in *asterisks*, in her own first-person voice.]`;
        }
    }
    c.setExtensionPrompt(`${MODULE}_quiet`, text, IN_CHAT, 0, false, ROLE_SYSTEM);
    state.lastQuiet = text;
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
        refreshQuiet();
    }
}

function onSettingsReady(params) {
    const a = state.armed;
    if (!a || Date.now() - a.at > 120000 || !inScope()) return;
    const s = settings();
    const bans = [];
    const habits = [];
    if (s.tagBans) bans.push(...TAG_BANS);
    if (s.echoGuard) {
        const c = ctx();
        const exclude = ['swipe', 'regenerate'].includes(a.type) ? c.chat.length - 1 : -1;
        const replies = recentReplies(exclude);
        const names = storyNames();
        const echo = repeatedPhrases(replies, recentPlayerText(), s.echoMaxBans, names);
        // Bans match anywhere, in any case, so an opener that starts on an article or "her" also
        // blocks it mid-sentence: with "The zip tie" banned she wrote "how much slack there is in
        // zip tie". Like the repeated phrases, those openers are left alone.
        const open = s.openerBans ? [...new Set(openers(replies.slice(0, 4)).map(o => openerWithoutName(o, names)).filter(Boolean))]
            .filter(o => !/^(the|a|an|her|his|its|their|my|your|this|that)\b/i.test(o)) : [];
        habits.push(...habitBans(replies));
        bans.push(...echo, ...open);
        state.lastEcho = { echo, open, habits };
    }
    // Under a "shut up" she can't open a quote, so she can't say anything out loud. The note alone
    // was not enough: asked for her keys, she handed them over with a line. Put first, so a cap on
    // the number of banned strings never drops them.
    // (Banning the body parts she kept reusing was tried and dropped: with "her ribs" banned she
    // wrote "the ache in ribs".)
    const first = [...(s.quietOrders && state.lastQuiet ? QUIET_BANS : []), ...(s.speechEnds ? SPEECH_END_BANS : [])];
    // The habits go before the repeated phrases and openers: if KoboldCpp caps the list, those are
    // the ones to lose.
    if (bans.length || first.length || habits.length) params.banned_strings = [...new Set([...first, ...(params.banned_strings || []), ...habits, ...bans])];
    state.lastBans = [...first, ...habits, ...bans];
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
    // The player's message joins the chat only after generation has started, so the quiet order
    // is worked out again here, before the prompt is put together.
    refreshQuiet();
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

// ---------------------------------------------------------------- feedback buttons
//
// 👍 / 👎 under each of the characters' replies, one vote per swipe, with an optional "why" after a
// 👎. Votes are kept on the message itself (message.feedback, keyed by swipe number), so they are
// saved in the chat file and travel with it when the chat is exported. Nothing reads them back to
// change a reply: they are the player's notes on what works and what doesn't.

const FEEDBACK_CSS = `
.sd-fb { display: flex; gap: 6px; align-items: center; margin-top: 4px; opacity: .4; font-size: .8em; }
.sd-fb:hover, .sd-fb.sd-voted { opacity: .9; }
.sd-fb button { background: none; border: none; padding: 0 2px; margin: 0; cursor: pointer; filter: grayscale(1); font-size: 1em; line-height: 1.4; }
.sd-fb button.sd-on { filter: none; }
.sd-fb .sd-fb-why { flex: 1; max-width: 26em; min-height: 0; height: 1.9em; font-size: .95em; padding: 0 6px; margin: 0; }
`;

/** The vote on the version of message `m` now showing, or null. */
function feedbackOf(m) {
    const f = m?.feedback?.[String(m.swipe_id ?? 0)];
    if (!f) return null;
    // a deleted swipe shifts the numbers of the ones after it: only trust a vote whose text still matches
    return f.start && !String(m.mes || '').startsWith(f.start) ? null : f;
}

function renderFeedback() {
    const s = settings();
    const c = ctx();
    for (const el of document.querySelectorAll('#chat .mes')) {
        const m = c.chat[Number(el.getAttribute('mesid'))];
        let box = el.querySelector('.sd-fb');
        if (!(s.enabled && s.feedback && m && !m.is_user && !m.is_system)) { box?.remove(); continue; }
        if (!box) {
            box = document.createElement('div');
            box.className = 'sd-fb';
            box.innerHTML = '<button type="button" class="sd-fb-up" title="This reply works">👍</button>'
                + '<button type="button" class="sd-fb-down" title="This reply is bad">👎</button>'
                + '<input class="sd-fb-why text_pole" placeholder="why? (optional)" maxlength="300">';
            const text = el.querySelector('.mes_text');
            if (text?.parentElement) text.parentElement.insertBefore(box, text.nextSibling);
            else el.append(box);
        }
        const f = feedbackOf(m);
        box.classList.toggle('sd-voted', !!f);
        box.querySelector('.sd-fb-up').classList.toggle('sd-on', f?.vote === 'up');
        box.querySelector('.sd-fb-down').classList.toggle('sd-on', f?.vote === 'down');
        const why = box.querySelector('.sd-fb-why');
        why.style.display = f?.vote === 'down' ? '' : 'none';
        if (document.activeElement !== why) why.value = f?.note || '';
    }
}

function messageOf(el) {
    const c = ctx();
    const m = c.chat[Number(el.closest('.mes')?.getAttribute('mesid'))];
    return m && !m.is_user ? m : null;
}

async function vote(el, kind) {
    const m = messageOf(el);
    if (!m) return;
    const key = String(m.swipe_id ?? 0);
    m.feedback ??= {};
    const was = feedbackOf(m);
    // clicking the same thumb again takes the vote back
    if (was?.vote === kind) delete m.feedback[key];
    else m.feedback[key] = { vote: kind, note: kind === 'down' ? (was?.note || '') : '', at: new Date().toISOString(), start: String(m.mes || '').slice(0, 40) };
    renderFeedback();
    if (kind === 'down' && m.feedback[key]) el.closest('.sd-fb')?.querySelector('.sd-fb-why')?.focus();
    await ctx().saveChat();
}

async function saveWhy(input) {
    const m = messageOf(input);
    const f = feedbackOf(m);
    if (!f || f.note === input.value.trim()) return;
    f.note = input.value.trim();
    await ctx().saveChat();
}

function initFeedback() {
    if (!document.getElementById('sd-fb-style')) {
        const style = document.createElement('style');
        style.id = 'sd-fb-style';
        style.textContent = FEEDBACK_CSS;
        document.head.append(style);
    }
    if (!state.feedbackBound) {
        state.feedbackBound = true;
        document.addEventListener('click', e => {
            const b = e.target instanceof Element ? e.target.closest('.sd-fb button') : null;
            if (!b) return;
            e.stopPropagation();
            vote(b, b.classList.contains('sd-fb-up') ? 'up' : 'down').catch(err => console.error('[StageDirections] vote', err));
        }, true);
        document.addEventListener('change', e => {
            if (e.target instanceof Element && e.target.classList.contains('sd-fb-why')) saveWhy(e.target).catch(err => console.error('[StageDirections] why', err));
        });
        document.addEventListener('keydown', e => {
            if (e.target instanceof Element && e.target.classList.contains('sd-fb-why') && e.key === 'Enter') { e.preventDefault(); e.target.blur(); }
        });
    }
    renderFeedback();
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
    <label class="checkbox_label"><input type="checkbox" id="stage_quiet"> After "shut up", keep her from talking to them until they speak to her</label>
    <label class="checkbox_label"><input type="checkbox" id="stage_speechend"> End her reply with her speech: no new paragraph after a closing quote (phrase bans while she writes)</label>    <label class="checkbox_label"><input type="checkbox" id="stage_feedback"> 👍 / 👎 under every reply (saved in the chat file)</label>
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
        el.addEventListener('change', () => { settings()[key] = el.checked; ctx().saveSettingsDebounced(); refreshOrdersPrompt(); renderScope(); renderFeedback(); });
    };
    bind('stage_enabled', 'enabled');
    bind('stage_all', 'allCharacters');
    bind('stage_tags', 'tagBans');
    bind('stage_echo', 'echoGuard');
    bind('stage_openers', 'openerBans');
    bind('stage_said', 'alreadySaid');
    bind('stage_orders_on', 'ordersEnabled');
    bind('stage_quiet', 'quietOrders');
    bind('stage_speechend', 'speechEnds');    bind('stage_feedback', 'feedback');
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
        [ev.CHAT_CHANGED, () => { refreshOrdersPrompt(); refreshAlreadySaid(); refreshQuiet(); renderScope(); }],
    ];
    // the thumbs follow every change to what's on screen; the DOM settles a moment after the event
    const laterFeedback = () => setTimeout(renderFeedback, 50);
    for (const name of ['CHARACTER_MESSAGE_RENDERED', 'MESSAGE_SWIPED', 'CHAT_CHANGED', 'MORE_MESSAGES_LOADED', 'MESSAGE_UPDATED', 'MESSAGE_EDITED', 'MESSAGE_DELETED']) {
        if (ev[name]) state.handlers.push([ev[name], laterFeedback]);
    }
    // SillyTavern awaits listeners one after another, so an extension that waits on a popup
    // (MemoryBooks asking for a lorebook, say) would hold everything behind it. Orders are read
    // before anyone else sees the player's message, so they are pinned before the reply starts.
    const first = new Set([ev.MESSAGE_RECEIVED, ev.MESSAGE_SENT]);
    for (const [name, fn] of state.handlers) {
        if (first.has(name) && typeof c.eventSource.makeFirst === 'function') c.eventSource.makeFirst(name, fn);
        else c.eventSource.on(name, fn);
    }
    state.api = { repeatedPhrases, openers, openerWithoutName, extractOrders, addOrder, removeOrder, settings, recentReplies, storyNames, saidLines, feedbackOf, renderFeedback, quietOrder, bodyRepeats, habitBans };
    settings();
    // an old tab may have saved its settings over newer ones: the version steps in settings() redo
    // themselves, and the system prompt is checked here and again once the app is ready
    if (settings().version !== state.savedVersion) { state.savedVersion = settings().version; c.saveSettingsDebounced(); }
    repairSystemPrompt();
    if (ev.APP_READY && !state.repairHooked) { c.eventSource.on(ev.APP_READY, repairSystemPrompt); state.repairHooked = true; }
    if (!state.commands) { registerCommands(); state.commands = true; }
    buildPanel();
    refreshOrdersPrompt();
    initFeedback();
    log('ready');
}

init();
