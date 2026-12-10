# Stage Directions

A SillyTavern extension that helps a local roleplay model stop repeating itself and keep following the player's out-of-character instructions. It was made for TheDrummer's Magidonia / Cydonia 24B on KoboldCpp.

It only acts on the characters it is turned on for: both Judy Hopps cards by default. You can change that in the extension's settings panel.

**It never touches what the model writes.** Everything it does happens before a reply starts: it adds short notes to the prompt and passes phrase bans to the backend. It never stops a reply early and never edits, trims, merges or reorders a reply afterwards. The model writes every word, and the shape of a reply comes from the prompt and the card.

## What it does

**No echo**
- Before each reply, it finds phrases she has used in two or more of her last 6 replies and asks KoboldCpp not to use them this time. This uses KoboldCpp's phrase banning: while writing, the model picks a different word instead, and nothing is cut out afterwards.
- Character names and words from the player's recent messages are never banned, because banning a name makes the model misspell it.
- A phrase never starts with a small word (her, the, and, in…): it would be "ankle throbs", not "her ankle throbs". KoboldCpp's ban lands on the first word of the phrase, and with "her" taken away the model wrote "the sprain in ankle throbs". Nor does a phrase start with a word in half or more of her recent replies (ankle, ribs, badge): with "ankle throbs" banned she broke a sentence off at "Her sprained". "throbs steady" only makes her pick another verb.
- Cydonia's narration habits (she stays very still, her voice stays flat or steady, her ankle throbs with every breath, she counts things, she waits, she keeps her eyes on someone, her hands stay visible) come in too many small variants for that. Each habit is banned as a whole once two of her last four replies show it, so its first use is always allowed. Aches are stricter: they came back in nearly every reply, each time worded a little differently, so one mention keeps them out of her next two replies. "She says it flat" and "*Waiting.*" are pure tics, so one use keeps them out of her next three. KoboldCpp only catches a ban that ends where a token ends ("apple" banned, it still wrote "apples"; " ache" banned, it still wrote " aches"), so each word is banned in all its forms. In a long chat the model copies its own earlier replies, and a prompt alone did not stop these. Like the other bans, none starts on "her" or a body part.
- It also steers her away from opening her narration or her speech the same way as her last few replies. These are banned as plain words ("She sits very", not "*She sits very"). With the asterisk or quote in front, KoboldCpp's ban landed on that mark, and the model often ended the reply there: an empty reply at the start, or a reply that stops before she speaks. An opening that starts on "the", "her" or the like is never banned: bans match anywhere in any case, and with "The zip tie" banned she wrote "slack there is in zip tie".

**An old tab can't undo changes**
- SillyTavern saves its whole settings file from whichever tab saves last, so a tab left open from before an update writes the old settings back.
- On load the extension redoes its own setting changes, and if the live system prompt still holds a line that was taken out of its preset (such as "Two paragraphs in all, with nothing after the second."), it reloads the prompt from the saved preset. The same happens when the live prompt lacks a line added since (`PROMPT_MARKERS` in `index.js`) that the saved preset has.

**Actions out of her speech (optional, off by default)**
- Asks KoboldCpp not to put an asterisk right against a quote mark (`" *`, `"*`, `* "`, `*"`). In practice that keeps *actions* out of her "speech", so narration and dialogue sit in separate paragraphs.
- Like the echo bans, this works while she writes: she picks another way to go on, and nothing is removed.
- It is per character, so other characters using the same sampler preset keep their own style.

**Her speech ends the reply (off by default since 0.3.3)**
- Off because two paragraphs is meant as a suggestion, not a rule: she can keep talking. Tick it to bring it back.
- Asks KoboldCpp not to start a new line right after a closing quote mark. Her replies kept running narration, speech, narration, speech in four short paragraphs; with this, a paragraph of speech is the last one, and she stops there or keeps talking.
- A quote inside *narration* (`*He said "not a sound."*`) ends in `"*`, so it is not affected.

**What she already said**
- A short note lists how each thing she said out loud in her last 5 replies began, and the questions she asked (including "I want to know…" and "tell me…").
- This is so she moves on instead of making the same point, conclusion or question again: when she speaks, she says something new.

**Tried and taken out (0.3.2)**
- A grammar that allowed at most two paragraphs. She spent both on narration and thoughts and never got to speak ("She says it quiet, flat…" and the reply ended), and some swipes came back as "...".
- Phrase-banning the body parts she kept reusing. With "her ribs" banned she wrote "the ache in ribs".

**Quiet when told to be**
- When the player's character tells her to shut up (or not to make a sound, stop talking, "no talking", "don't say anything", "head down, mouth shut", "quiet now", "sit there nice and quiet"…), a short note before each reply says she says nothing out loud to them: no pleading, warning or bargaining, just what she does and her thoughts.
- While it stands, quote marks are banned for her reply (KoboldCpp's phrase banning, like the echo bans), so she can't open a line of speech at all. The note alone wasn't enough: asked for her keys under "Not a sound", she handed them over with a line. So are a paragraph that doesn't open with an asterisk and "she says / speaks / whispers…": with only the quotes banned, she wrote her line as plain text.
- It holds through messages of pure narration ("he keeps driving") and lifts as soon as they say something else to her, or the player's narration has her speak ("she can't help but ask him…").
- A spoken line that names whoever gave the order ("You Cade?" from a driver pulling up) is someone else talking to them, so it doesn't lift it.
- Only the player's messages are read for this. Her own replies never lift it.

**👍 / 👎 under every reply**
- Small thumbs under each of the characters' replies. Each swipe has its own vote, and clicking the same thumb again takes it back.
- After a 👎, an optional "why?" box appears. Type a few words and press Enter.
- Votes are saved in the chat file (in the message's `feedback` field, keyed by swipe number), so an exported chat carries them. Nothing reads them back to change a reply: they are notes for whoever tunes the character.

**Player orders that stick**
- Write an instruction in `((double parentheses))`, `(OOC: ...)` or `[OOC ...]`, or send a message that is only `[...]`, and it is pinned into the prompt right before the reply.
- Orders with words like "stop", "don't", "never", "always", "from now on", "keep", "more" or "less" are pinned for the whole chat. Anything else applies to the next reply only.
- A toast confirms each one.
- `/orders` lists them, `/order <text>` adds one by hand, and `/order-remove <number|all>` removes them. They are saved with the chat.

## Settings

Everything is in **Extensions → Stage Directions**: on/off, which characters, each feature on its own (the thumbs included), the list of pinned orders, and a debug log.

## Install

Extensions → Install extension → paste this repository's URL.

## Notes

- Built for the Text Completion API with KoboldCpp. The phrase bans use KoboldCpp's `banned_strings`. Other backends ignore them, and the notes and orders still work.
- SillyTavern runs "message sent" handlers one after another. This extension puts its own handler first, so an extension that waits on a popup can't stop an order from being pinned before the reply starts.
